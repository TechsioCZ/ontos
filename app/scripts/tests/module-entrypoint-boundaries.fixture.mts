import { link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Schema } from 'effect';
import { afterAll, expect } from 'effect-rstest';
import { checkModuleEntrypointBoundaries as checkModuleEntrypointBoundariesEffect } from '../check-module-entrypoint-boundaries.mts';
import {
  PublicContractOwnerAppIdSchema,
  PublicContractOwnerModuleIdSchema,
  hasGeneratedActionRegistrationBinding,
} from '../generated-governed-http-boundary.mts';
import { assertPublishedCrossMicroVerticalContractUsage } from '../published-outbox-contracts.mts';

const SHELL_TSCONFIG_PATH = 'apps/shell-super-app/tsconfig.json';
const SHARED_CONTRACTS_LINK_PATH = 'node_modules/@app/shared-contracts';
const TAX_VERTICAL_PATH = 'verticals/tax';
export const PRIVATE_COLOCATED_CALLABLE_CASE = 'private co-located callable';
export const PARTY_VERTICAL_PATH = 'verticals/party-registry';

export const PARTY_CONTRACTS_PACKAGE_PATH = 'packages/party-registry-contracts';
/** Party Registry's published Counterparty currentness read, which its module API mounts. */
export const PARTY_CURRENTNESS_CONTRACTS_PACKAGE_PATH = 'packages/party-registry-currentness-contracts';

export const MARKET_DEPLOYMENT_ID = 'commerce-market-catalog';
export const PARTY_RESOURCE_SOURCE_PATH = './shared/resources/party.ts';
export const CUSTOMER_CONTEXT_VERTICAL_PATH = 'verticals/commerce-customer-context';
export const CUSTOMER_CONTEXT_DEPLOYMENT_ID = 'commerce-customer-context';
export const CUSTOMER_CONTEXT_PRIVATE_CONTRACT_PATH =
  'verticals/commerce-customer-context/src/handlers/private-contract.ts';
export const PRIVACY_VERTICAL_PATH = 'verticals/privacy';
const PUBLISHED_CONTRACT_PACKAGE_PATHS = ['packages/communications-contracts', 'packages/privacy-contracts'] as const;

export const WORKSPACE_MANIFEST_PATH = 'pnpm-workspace.yaml';
export const WORKSPACE_DEPENDENCY_VERSION = 'workspace:*';
export const SHELL_PACKAGE_JSON_PATH = 'apps/shell-super-app/package.json';
export const SHELL_PACKAGE_SPECIFIER = '@app/shell-super-app';
export const APP_PACKAGE_LINK_DIRECTORY = 'node_modules/@app';
export const FOREIGN_PRIVATE_DIAGNOSTIC = 'foreign private';
export const VERTICALS_WORKSPACE_DECLARATION = 'packages:\n  - packages/*\n  - verticals/*\n';
export const SHARED_CONTRACTS_PACKAGE_JSON_PATH = 'packages/shared-contracts/package.json';
export const SHARED_PROBLEM_DETAILS_SOURCE_PATH = 'packages/shared-contracts/src/problem-details.ts';
export const SHARED_CONTRACTS_WORKSPACE_NAME = 'shared-contracts';
export const SHARED_CONTRACTS_WORKSPACE_PATH = 'packages/shared-contracts';
export const CATALOG_VERTICAL_PATH = 'verticals/catalog';
export const CATALOG_SELECTION_CONTRACT_SUBPATH = 'catalog-selection-evidence';

const CATALOG_SELECTION_PACKAGE_PATH = 'packages/catalog-selection-contracts';
const CATALOG_CUSTOMER_PRODUCT_PACKAGE_PATH = 'packages/catalog-customer-product-contracts';
const CUSTOMER_CONTEXT_VALUE_PACKAGES = [CATALOG_SELECTION_PACKAGE_PATH] as const;

/**
 * What a fixture copying Customer Context needs beside it: the contract packages the module reaches, and the owner
 * modules those packages name (their package reads are judged against modules the topology knows).
 */
const CUSTOMER_CONTEXT_REACH = [
  'packages/commerce-customer-context-contracts',
  'packages/customer-market-retirement-contracts',
  'packages/customer-payment-term-contracts',
  'packages/payment-term-catalog-contracts',
  // the Portal Auth issuance source Read is published through its own contracts package
  'packages/portal-auth-contracts',
  // the Counterparty invitation assessment and release Reads are published through their own contracts package
  'packages/counterparty-invitation-contracts',
  // customer-price-group-resolution calls the Catalog's operation reference from this package.
  'packages/price-group-catalog-contracts',
  'verticals/payment-term-catalog',
  'verticals/price-group-catalog',
  // Customer Context's contracts take Party Registry's contracts and resources, which the seam follows.
  'packages/party-registry-contracts',
  PARTY_VERTICAL_PATH,
] as const;

const PRIVACY_CONTRACTS_PACKAGE_PATH = 'packages/privacy-contracts';

/** Party Registry's source reads take Privacy's published source processing eligibility, held by this manifest alone. */
const PRIVACY_CONTRACTS_PACKAGE_JSON_PATH = `${PRIVACY_CONTRACTS_PACKAGE_PATH}/package.json`;

const COMMUNICATIONS_CONTRACTS_PACKAGE_JSON_PATH = 'packages/communications-contracts/package.json';

/**
 * Published reads Customer Context and Party Registry take, held by their packages' manifests alone: Pricing's
 * currencies (purchase currency resolution), Communications' outcome feed (the Portal Auth delivery reader) and
 * Privacy's source processing eligibility. Guest discovery also declares a call to Storefront Registry's current
 * application operation; the read declaration checks that its provider publishes the subpath.
 */
const CUSTOMER_CONTEXT_PUBLISHED_PACKAGE_MANIFESTS = [
  'packages/pricing-contracts/package.json',
  COMMUNICATIONS_CONTRACTS_PACKAGE_JSON_PATH,
  PRIVACY_CONTRACTS_PACKAGE_JSON_PATH,
  'packages/storefront-registry-contracts/package.json',
] as const;

const CUSTOMER_CONTEXT_REACH_OWNERS = [
  { id: 'catalog', path: CATALOG_VERTICAL_PATH },
  { id: 'party-registry', path: PARTY_VERTICAL_PATH },
  { id: 'payment-term-catalog', path: 'verticals/payment-term-catalog' },
  { id: 'price-group-catalog', path: 'verticals/price-group-catalog' },
] as const;

export const PRICING_SHARED_API_PATH = 'verticals/pricing/shared/api.ts';
export const PRICING_HANDLER_PATH = 'verticals/pricing/api/index.ts';

export const BOUNDARY_FIXTURE_TOPOLOGY = 'topology/reference-topology.json';
export const BOUNDARY_FIXTURE_SHELL_ID = 'shell-super-app';
export const BOUNDARY_FIXTURE_SHELL_PATH = 'apps/shell-super-app';
export const BOUNDARY_FIXTURE_INVENTORY = '.codex/reports/authorization/protected-entrypoints.json';
export const IMPORTED_MODULE_KEY_PROPERTY = 'moduleKey: MODULE_KEY,';
export const STOCK_LIST_SERVER_CONTRACT_IMPORT = '../shared/apis/stock-list.ts';
export const INVENTORY_DEPLOYMENT_ID = 'inventory-stock';
export const STOCK_LIST_CLIENT_CONTRACT_IMPORT = '../../shared/apis/stock-list.ts';
export const SCHEMA_DISPATCH_IMPORTS = 'Effect, Redacted, Schema';
export const INVENTORY_AUDIENCE_OPTION = "audience: 'inventory-stock'";
export const RESERVE_CLIENT_RELATIVE_IMPORT = '../src/api/reserve-action-client.ts';

export const INVENTORY_PACKAGE_SPECIFIER = '@app/inventory-stock';
export const INVENTORY_MODULE_ID = 'inventory.stock';
export const RESERVE_PUBLISHED_SOURCE = 'packages/inventory-public-contracts/src/reserve-action.ts';

export const STOCK_LIST_PUBLISHED_SOURCE = 'packages/inventory-public-contracts/src/stock-list.ts';

export const UNUSED_NATIVE_API_DECLARATION = 'const unusedNativeContract =';
export const NATIVE_HTTP_SOURCE_IMPORT = "from 'effect/http-api'";
export const FAKE_HTTP_SOURCE_IMPORT = "from './fake-native.ts'";
export const CONNECTED_ENTRYPOINT_PROPERTY = 'entrypoint: selectedReadContext';
export const CORE_RUNTIME_SOURCE_IMPORT = "from '@app/core-runtime'";
export const FAKE_CORE_SOURCE_IMPORT = "from './fake-core.ts'";

export const EXPECTED_EFFECT_FAILURE = 'Expected the Effect to fail';
export const GOVERNED_SEARCH_HEADER =
  '// @generated by OntOS Codesmith Governed Contribution v1\n// @ontos-contribution-kind search-provider\n';
export const acceptsTypedGtinBinding = (source: string) =>
  hasGeneratedActionRegistrationBinding(source, 'confirmGtin', 'ConfirmGtin', 'commerce.catalog');

/** The workspace's library packages a fixture may hold some files of, beside their manifests, by package name. */
const CORE_RUNTIME_PATH = 'packages/core-runtime';
const LIBRARY_PACKAGES = new Map([
  ['@app/core-runtime', CORE_RUNTIME_PATH],
  ['@app/shared-contracts', SHARED_CONTRACTS_WORKSPACE_PATH],
]);
const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '../..');
const BUILD_DIRECTORIES = new Set(['node_modules', 'dist', '.output', '.modern', 'coverage']);
const LIBRARY_MANIFEST = 'package.json';
const LIBRARY_COPY_PREFIX = 'ontos-libraries-';
/** A JavaScript, TypeScript or JSON file: what a fixture's specifiers may name. */
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/u;
const LibraryExportSchema = Schema.Union([
  Schema.String,
  Schema.Struct({ node: Schema.String }),
  Schema.Struct({ default: Schema.String }),
]);
const libraryExportPath = (published: typeof LibraryExportSchema.Type): string => {
  if (Schema.is(Schema.String)(published)) {
    return published;
  }
  return 'node' in published ? published.node : published.default;
};
const LibraryManifestSchema = Schema.Struct({ exports: Schema.Record(Schema.String, LibraryExportSchema) });
const ProcessGoneSchema = Schema.Struct({ code: Schema.Literal('ESRCH') });

const fileExists = async (file: string) => {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
};

/** Every static specifier a source names, by a plain scan: `from '…'`, `import '…'`, `import('…')`, `require('…')`. */
const specifiersOf = (source: string): readonly string[] =>
  [...source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*(?:\(\s*)?['"](?<specifier>[^'"\n]+)['"]/gu)].flatMap((match) =>
    match.groups?.['specifier'] === undefined ? [] : [match.groups['specifier']],
  );

/** What TypeScript's `Bundler` resolution substitutes for a JavaScript extension, in its order (the specification's table). */
const SUBSTITUTED_EXTENSIONS = new Map([
  ['.cjs', ['.cts', '.d.cts', '.cjs']],
  ['.js', ['.ts', '.tsx', '.d.ts', '.js', '.jsx']],
  ['.jsx', ['.tsx', '.d.ts', '.jsx']],
  ['.mjs', ['.mts', '.d.mts', '.mjs']],
]);
const IMPLIED_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];

/** What TypeScript's `Bundler` resolution tries for a path, in its order. */
const bundlerCandidates = (base: string): readonly string[] => {
  const extension = path.posix.extname(base);
  const substituted = SUBSTITUTED_EXTENSIONS.get(extension);
  if (substituted !== undefined) {
    return substituted.map((replacement) => `${base.slice(0, -extension.length)}${replacement}`);
  }
  return [
    base,
    ...IMPLIED_EXTENSIONS.map((implied) => `${base}${implied}`),
    ...IMPLIED_EXTENSIONS.map((implied) => `${base}/index${implied}`),
  ];
};

/** The library packages as the workspace holds them: their source files, read once, and what their manifests export. */
interface Libraries {
  readonly copy: string;
  readonly exports: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly sources: ReadonlyMap<string, string>;
}

/**
 * Where a specifier of `importer` names a library file or a file `exists` holds, a path and what a library's
 * `exports` publishes alike under the `Bundler` candidates; nothing for any other module.
 */
const resolvedIn =
  (libraries: Libraries, exists: (file: string) => boolean) =>
  (importer: string, specifier: string): string | undefined => {
    const [scope, name, ...rest] = specifier.split('/');
    const directory = LIBRARY_PACKAGES.get(`${scope}/${name}`);
    const published =
      directory === undefined
        ? undefined
        : libraries.exports.get(directory)?.get(rest.length === 0 ? '.' : `./${rest.join('/')}`);
    let target: string | undefined;
    if (specifier.startsWith('.')) {
      target = path.posix.join(path.posix.dirname(importer), specifier);
    } else if (directory !== undefined && published !== undefined) {
      target = path.posix.join(directory, published);
    }
    return target === undefined
      ? undefined
      : bundlerCandidates(target).find((candidate) => libraries.sources.has(candidate) || exists(candidate));
  };

/** Every source file of a workspace directory, read, and copied read-only into `copy`. */
const copyReadOnly = (copy: string, directory: string): Effect.Effect<readonly (readonly [string, string])[]> =>
  Effect.gen(function* copyReadOnlyDirectory() {
    const entries = yield* Effect.promise(
      async () => await readdir(path.join(WORKSPACE_ROOT, directory), { withFileTypes: true }),
    );
    yield* Effect.promise(async () => await mkdir(path.join(copy, directory), { recursive: true }));
    const copied = yield* Effect.forEach(
      entries,
      (entry): Effect.Effect<readonly (readonly [string, string])[]> => {
        const file = `${directory}/${entry.name}`;
        if (entry.isDirectory() && !BUILD_DIRECTORIES.has(entry.name)) {
          return copyReadOnly(copy, file);
        }
        return entry.isFile() && SOURCE_FILE.test(entry.name)
          ? Effect.promise(async () => {
              const source = await readFile(path.join(WORKSPACE_ROOT, file), 'utf-8');
              await writeFile(path.join(copy, file), source, { mode: 0o444 });
              return [[file, source] as const];
            })
          : Effect.succeed([]);
      },
      { concurrency: 'unbounded' },
    );
    return copied.flat();
  });

/** Whether the process that made a copy is gone, so the copy is a crashed run's. */
const isStaleCopy = (name: string): boolean => {
  const pid = Number(name.slice(LIBRARY_COPY_PREFIX.length).split('-')[0]);
  if (!Number.isInteger(pid) || pid === process.pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Schema.is(ProcessGoneSchema)(error);
  }
};

/**
 * One read-only copy of the library packages per test file, made when a fixture first holds files of one and removed
 * after the file's tests; a copy a crashed run left is removed when the next copy is made. Fixtures link to it, never
 * to the workspace's own packages.
 */
const libraryCopies = new Map<'libraries', Libraries>();
afterAll(async () => {
  await Promise.all(
    [...libraryCopies.values()].map(async ({ copy }) => await rm(copy, { force: true, recursive: true })),
  );
});
const sharedLibraries = Effect.gen(function* copyLibraries() {
  const known = libraryCopies.get('libraries');
  if (known !== undefined) {
    return known;
  }
  const stale = (yield* Effect.promise(async () => await readdir(os.tmpdir()))).filter(
    (name) => name.startsWith(LIBRARY_COPY_PREFIX) && isStaleCopy(name),
  );
  yield* Effect.promise(
    async () =>
      await Promise.all(
        stale.map(async (name) => await rm(path.join(os.tmpdir(), name), { force: true, recursive: true })),
      ),
  );
  const copy = yield* Effect.promise(
    async () => await mkdtemp(path.join(os.tmpdir(), `${LIBRARY_COPY_PREFIX}${process.pid}-`)),
  );
  const sources = new Map(
    (yield* Effect.forEach([...LIBRARY_PACKAGES.values()], (directory) => copyReadOnly(copy, directory))).flat(),
  );
  const exports = new Map(
    [...LIBRARY_PACKAGES.values()].map((directory) => {
      const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(LibraryManifestSchema))(
        sources.get(`${directory}/${LIBRARY_MANIFEST}`) ?? '{"exports":{}}',
      );
      return [
        directory,
        new Map(
          Object.entries(manifest.exports).map(([subpath, published]) => [subpath, libraryExportPath(published)]),
        ),
      ] as const;
    }),
  );
  const libraries: Libraries = { copy, exports, sources };
  libraryCopies.set('libraries', libraries);
  return libraries;
});

/** The files a fixture holds under a directory, by their paths from the fixture's root. */
const fixtureFiles = (root: string, directory: string): Effect.Effect<readonly string[]> =>
  Effect.gen(function* listFixtureFiles() {
    const entries = yield* Effect.promise(async () => {
      try {
        return await readdir(path.join(root, directory), { withFileTypes: true });
      } catch {
        return [];
      }
    });
    const files = yield* Effect.forEach(
      entries,
      (entry) =>
        entry.isDirectory()
          ? fixtureFiles(root, `${directory}/${entry.name}`)
          : Effect.succeed([`${directory}/${entry.name}`]),
      { concurrency: 'unbounded' },
    );
    return files.flat();
  });

/** A fixture file's source, empty when the fixture has no such file. */
const fixtureSource = (root: string, file: string) =>
  Effect.promise(async () => {
    try {
      return await readFile(path.join(root, file), 'utf-8');
    } catch {
      return '';
    }
  });

/**
 * The library files the fixture's own sources name, every source file of it outside the library packages (owner files,
 * contract package files, the Shell's), by a plain scan of their specifiers: what any check may read of a library.
 */
const fixtureNamedLibraryFiles = (root: string, libraries: Libraries) =>
  Effect.gen(function* namedByFixture() {
    const libraryDirectories = [...LIBRARY_PACKAGES.values()].map((directory) => `${directory}/`);
    const sources = (yield* Effect.forEach(['apps', 'verticals', 'packages'], (top) => fixtureFiles(root, top)))
      .flat()
      .filter((file) => SOURCE_FILE.test(file) && !libraryDirectories.some((directory) => file.startsWith(directory)));
    const resolve = resolvedIn(libraries, () => false);
    const named = new Set<string>();
    for (const file of sources) {
      for (const specifier of specifiersOf(yield* fixtureSource(root, file))) {
        const target = resolve(file, specifier);
        if (target !== undefined && libraries.sources.has(target)) {
          named.add(target);
        }
      }
    }
    return named;
  });

/**
 * The library files a fixture holds: those it wrote, and, of each library it holds files of, the files its own sources
 * name, with every library file those reach, so every file a held library's specifier names exists. A fixture that
 * holds a library by its manifest alone holds none of its files.
 */
const heldLibraryFiles = (root: string, libraries: Libraries, named: ReadonlySet<string>) =>
  Effect.gen(function* libraryClosure() {
    const written = new Map(
      (yield* Effect.forEach([...LIBRARY_PACKAGES.values()], (directory) => fixtureFiles(root, directory)))
        .flat()
        .filter((file) => path.posix.basename(file) !== LIBRARY_MANIFEST)
        .map((file) => [file, file] as const),
    );
    const writtenSources = new Map(
      yield* Effect.forEach([...written.keys()], (file) =>
        fixtureSource(root, file).pipe(Effect.map((source) => [file, source] as const)),
      ),
    );
    const resolve = resolvedIn(libraries, (file) => writtenSources.has(file));
    const libraryOf = (file: string) =>
      [...LIBRARY_PACKAGES.values()].find((directory) => file.startsWith(`${directory}/`));
    const held = new Set<string>();
    const pending = [...written.keys()];
    const heldLibraries = new Set<string>();
    while (pending.length > 0) {
      for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
        if (!held.has(file)) {
          held.add(file);
          heldLibraries.add(libraryOf(file) ?? '');
          for (const specifier of specifiersOf(writtenSources.get(file) ?? libraries.sources.get(file) ?? '')) {
            const target = resolve(file, specifier);
            if (target !== undefined && (libraries.sources.has(target) || writtenSources.has(target))) {
              pending.push(target);
            }
          }
        }
      }
      // A library the closure enters is held: the files the fixture's sources name of it are held too.
      pending.push(...[...named].filter((file) => !held.has(file) && heldLibraries.has(libraryOf(file) ?? '')));
    }
    return [...held].filter((file) => !writtenSources.has(file));
  });

/**
 * The library files a fixture holds beside the ones it wrote (`heldLibraryFiles`), linked from the shared read-only
 * copy; `write` gives a fixture its own file before it edits a linked one.
 */
const holdLibraryFiles = (root: string) =>
  Effect.gen(function* holdLibraries() {
    const holdsAny = (yield* Effect.forEach([...LIBRARY_PACKAGES.values()], (directory) =>
      fixtureFiles(root, directory),
    ))
      .flat()
      .some((file) => path.posix.basename(file) !== LIBRARY_MANIFEST);
    if (holdsAny) {
      const libraries = yield* sharedLibraries;
      const linked = yield* heldLibraryFiles(root, libraries, yield* fixtureNamedLibraryFiles(root, libraries));
      yield* Effect.forEach(
        linked,
        (file) =>
          Effect.promise(async () => {
            if (!(await fileExists(path.join(root, file)))) {
              await mkdir(path.dirname(path.join(root, file)), { recursive: true });
              await link(path.join(libraries.copy, file), path.join(root, file));
            }
          }),
        { concurrency: 'unbounded', discard: true },
      );
    }
  });

export const checkModuleEntrypointBoundaries = (root: string) =>
  holdLibraryFiles(root)
    .pipe(Effect.andThen(checkModuleEntrypointBoundariesEffect(root)))
    .pipe(
      Effect.provide(NodeServices.layer),
      // Generated fixtures have no Git history. Keep their inventory identity
      // explicit and independent of the host's Git integration.
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ULTRAMODERN_SOURCE_REVISION: 'working-tree',
          }),
        ),
      ),
    );

export const ARCHIVE_ORGANIZATION_DECLARATION = 'export const archiveOrganizationEngagementAction';

export const PAYLOAD_SCHEMA_PROPERTY = 'payloadSchema:';

export const READ_ACCESS_SOURCE = "access: 'read'";

export const PUBLIC_AUTHORIZATION_SOURCE = "kind: 'public'";

export const PROTECTED_AUTHORIZATION_SOURCE = "{ kind: 'protected' }";

export const protectedAuthorizationSource = "authorization: { kind: 'protected' },";

export const AUTHENTICATE_PRINCIPAL_BINDING = 'authenticatePrincipal: authenticateOperationPrincipal';

export const STOCK_LIST_STEM = 'stock-list';

export const GATEWAY_CONTRACT_FILE = 'packages/shared-contracts/src/gateway-context.ts';

export const STOREFRONT_TOKEN_CONTRACT_FILE = 'packages/shared-contracts/src/storefront-client-token.ts';

export const STOCK_LIST_READ_BINDING = 'registration: stockListRead';

export const STOCK_LIST_READ_FILE = 'verticals/inventory-stock/src/api/stock-list.read.ts';

export const ACTION_HEADER_FOR_TEST = '// @generated by OntOS Codesmith Action v1';

export const GATEWAY_BYPASS_MARKER = 'operationGateway.bypass';

export const GATEWAY_INVOKE_MARKER = 'operationGateway.invoke';

export const GATEWAY_IMPORT = "import { operationGateway } from './action-gateway.ts';";

export const CLIENT_CONFIG_DECLARATION = '  makeGovernedEffectBffClient(';

export const INVENTORY_CONTRACT_IMPORT = '../../shared/apis/inventory-items-search.ts';
export const OPTIONS_CALL_TAIL = 'options,\n  );';
export const AUTHORIZATION_VALUE = '      credential,';

export const AUTHORIZATION_VALUE_TAIL = "      credential: Redacted.make('Bearer bypass'),";

export const CORRELATION_VALUE = '      requestCorrelation,';

export const CORRELATION_VALUE_TAIL = "      requestCorrelation: requestCorrelation || 'wrong',";

export const INVENTORY_API_PREFIX = '/inventory-stock-api';
export const DEFAULT_API_PREFIX = "defaultApiPrefix: '/inventory-stock-api'";

export const DEFAULT_API_PREFIX_TAIL = "defaultApiPrefix: '/inventory-stock-api' + '/wrong'";

export const SHARED_GATEWAY_FACTORY = 'makeSharedOperationGateway(ACTION_GATEWAY_AUDIENCE, acquire)';

export const SCHEMA_VERSION_ONE = "schemaVersion: '1'";

export const MODULE_API_KIND = 'module-api';

export const MODULE_API_HEADER = '// @generated by OntOS Codesmith module-api v1\n';

export const MANIFEST_SEARCH_END = '    // </generated-module-manifest-search>';

export const STOCK_LIST_API_BINDING = '.addHttpApi(StockListApi)';

export const ACTION_FILE = 'verticals/inventory-stock/src/actions/reserve.action.ts';

export const WORKER_FILE = 'verticals/inventory-stock/src/workers/project.worker.ts';

const SHARED_CLIENT_RUNTIME_SOURCE_PATH = 'packages/shared-contracts/src/client-runtime.ts';
export const PARTY_API_CLIENT_EXPORT = './api/client';

export const PARTY_API_CLIENT_SPECIFIER = '@app/party-registry/api/client';

export const PARTY_CLIENT_SOURCE_PATH = './src/api/party-registry-client.ts';

export const PARTY_DEPLOYMENT_ID = 'party-registry';

const PARTY_MANIFEST_PATH = './vertical.manifest.ts';

export const PARTY_MODULE_ID = 'party.registry';
export const CANONICAL_MODULE_ROUTE = 'apps/shell-super-app/src/routes/[lang]/$/route.meta.ts';
export const CANONICAL_MODULE_LOADER = 'apps/shell-super-app/src/routes/[lang]/$.data.ts';
export const CANONICAL_MODULE_CLIENT_LOADER = 'apps/shell-super-app/src/routes/[lang]/$.data.client.ts';
export const CANONICAL_LOADER_FIXTURE = 'export const loader = true;';
export const PRIVATE_ROUTE_METADATA = 'public: false';
export const CANONICAL_ROUTE_SOURCE = `import { defineSystemModuleEntrypoint } from '@app/core-runtime';
export const routeMeta = {
  canonicalPath: '/*', public: false, indexable: false, ownerAppId: 'shell-super-app',
  entrypoint: defineSystemModuleEntrypoint({ access: 'read', authorization: { kind: 'authenticated_principal' }, entrypointKey: 'shell-super-app.page.canonical-module-target', moduleKey: 'shell-super-app', role: 'page' }),
};`;

export const PARTY_OUTBOX_SPECIFIER = '@app/party-registry/outbox/party-created';

export const PARTY_PACKAGE_NAME = '@app/party-registry';

export const INVENTORY_VERTICAL_PATH = 'verticals/inventory-stock';

export const INVENTORY_REGISTRATION_PATH = `${INVENTORY_VERTICAL_PATH}/vertical.registration.ts`;

export const INVENTORY_RUNTIME_ID = 'inventory-runtime';

export const validAction = `${ACTION_HEADER_FOR_TEST}
// @ontos-action-owner inventory.stock
// @ontos-action-slug reserve
const entrypoint = defineTenantModuleEntrypoint({ access: 'write', authorization: { kind: 'protected' }, entrypointKey: 'inventory.stock.reserve', moduleKey: 'inventory.stock', role: 'action' });
`;

const validWorker = `// @generated by OntOS Codesmith Outbox Worker v1
// @ontos-outbox-worker-key inventory.stock.project
// @ontos-outbox-worker-owner inventory.stock
// @ontos-outbox-worker-producer producer.core
// @ontos-outbox-worker-topic producer.created
const entrypoint = defineTenantModuleEntrypoint({ access: 'background', authorization: { kind: 'owner_local_background' }, entrypointKey: 'inventory.stock.project', moduleKey: 'inventory.stock', role: 'worker' });
`;

export const write = (root: string, file: string, source: string) =>
  Effect.gen(function* testEffect1() {
    const target = path.join(root, file);
    yield* Effect.tryPromise(async () => await mkdir(path.dirname(target), { recursive: true }));
    // A file linked from the shared library copy is replaced, never written through.
    yield* Effect.tryPromise(async () => await rm(target, { force: true }));
    yield* Effect.tryPromise(async () => await writeFile(target, source, 'utf-8'));
  });

export const governedClientFixture = (options: {
  readonly apiValue: string;
  readonly authorizedOperation: string;
  readonly clientHelper: string;
  readonly contractImport: string;
  readonly endpointGroup: string;
  readonly generatedHeader: string;
  readonly invocationKind: 'module-api' | 'provider';
  readonly publicOperation: string;
}): string => {
  const apiStem = options.apiValue.replace(/Api$/u, '');
  const operationStem =
    options.invocationKind === MODULE_API_KIND ? apiStem : apiStem.replace(/(?:Report|Search)$/u, '');
  const requestType =
    options.invocationKind === MODULE_API_KIND ? `${apiStem}Request` : `${operationStem}ProviderRequest`;
  return `${options.generatedHeader}import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';
import { ${options.apiValue} } from '${options.contractImport}';
import type { ${requestType} } from '${options.contractImport}';
${GATEWAY_IMPORT}
export interface ${operationStem}ClientOptions {
  readonly baseUrl?: string | URL;
  readonly compositionRevision?: string;
}
type ${apiStem}AuthorizedInvocation = readonly [credential: string, requestCorrelation: string, options?: ${operationStem}ClientOptions];
type ${apiStem}OperationInvocation = readonly [requestCorrelation: string, options?: ${operationStem}ClientOptions];
const ${options.clientHelper} = (
  credential: Redacted.Redacted<string>,
  requestCorrelation: string,
  options: ${operationStem}ClientOptions,
) =>
  makeGovernedEffectBffClient(
    {
      api: ${options.apiValue},
      credential,
      defaultApiPrefix: '/inventory-stock-api',
      requestCorrelation,
    },
    options,
  );
export const ${options.authorizedOperation} = (
  payload: ${requestType},
  ...[credential, requestCorrelation, options = {}]: ${apiStem}AuthorizedInvocation
) =>
  ${options.clientHelper}(Redacted.make(credential), requestCorrelation, options).pipe(
    Effect.flatMap((client) => client.${options.endpointGroup}.execute({ payload })),
  );
export const ${options.publicOperation} = (
  payload: ${requestType},
  ...[requestCorrelation, options = {}]: ${apiStem}OperationInvocation
) =>
  operationGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
    ${options.authorizedOperation}(payload, credential, requestCorrelation, {
      ...options,
      baseUrl: apiBaseUrl,
      compositionRevision,
    }),
  );`;
};

export const problemKinds = [
  ['authentication', 'Authentication', 401],
  ['invalid', 'Invalid', 400],
  ['unavailable', 'Unavailable', 503],
  ['forbidden', 'Forbidden', 403],
  ['notFound', 'NotFound', 404],
  ['policyIneligible', 'Policy', 422],
  ['policyConflict', 'PolicyConflict', 409],
  ['internal', 'Internal', 500],
] as const;

export const governedServerFixture = (options: {
  readonly apiValue: string;
  readonly contractImport: string;
  readonly exportedName: string;
  readonly generatedHeader: string;
  readonly group: string;
  readonly readValue: string;
}): string => {
  const provider = options.generatedHeader !== MODULE_API_HEADER;
  const schemaStem = provider
    ? options.apiValue.replace(/(?:Search|Report)Api$/u, 'Provider')
    : options.apiValue.replace(/Api$/u, '');
  const contractStem = path.posix.basename(options.contractImport, '.ts');
  const name = provider ? contractStem.replace(/-(?:search|report)$/u, '') : contractStem;
  let directory = 'api';
  if (provider) {
    directory = options.apiValue.endsWith('ReportApi') ? 'reports' : 'search';
  }
  const readSuffix = provider ? 'provider' : 'read';
  return `${options.generatedHeader}import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { makeGovernedReadHttpHandler } from '@app/core-runtime/http/governed-read';
import { makeGovernedReadProblems } from '@app/shared-contracts/server/effect-bff-runtime';
import { authenticateOperationPrincipal } from './auth/action-principal.ts';
import { api } from '../shared/api.ts';
import { ${options.readValue} } from '../src/${directory}/${name}.${readSuffix}.ts';
import { ${problemKinds.map(([, suffix]) => `${schemaStem}${suffix}ProblemSchema`).join(', ')} } from '${options.contractImport}';
const problems = makeGovernedReadProblems({
${problemKinds.map(([key, suffix]) => `  ${key}: ${schemaStem}${suffix}ProblemSchema,`).join('\n')}
});
export const ${options.exportedName} = HttpApiBuilder.group(
  api,
  '${options.group}',
  (handlers) => handlers.handle('execute', makeGovernedReadHttpHandler({
    authenticatePrincipal: authenticateOperationPrincipal,
    problems,
    registration: ${options.readValue},
  })),
);`;
};

export const moduleContractFixture = (name: string, type: string, camel: string): string => {
  const schemaStem = type;
  return `${MODULE_API_HEADER}import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
${problemKinds.map(([key, suffix, status]) => `export const ${schemaStem}${suffix}ProblemSchema = ${key === 'unavailable' ? 'makeRetryableProblemDetailsSchema' : 'makeProblemDetailsSchema'}('${schemaStem}${suffix}Problem', ${status});`).join('\n')}
export const ${type}Api = HttpApi.make('${type}Api').add(HttpApiGroup.make('${camel}').add(HttpApiEndpoint.post('execute', '/reads/${name}', {
  payload: ${type}RequestSchema,
  success: ${type}ResponseSchema,
  error: [${['Invalid', 'Authentication', 'Forbidden', 'NotFound', 'PolicyConflict', 'Policy', 'Unavailable', 'Internal'].map((suffix) => `${type}${suffix}ProblemSchema`).join(', ')}],
})));`;
};

export const moduleReadFixture = (
  name: string,
  type: string,
  camel: string,
): string => `${MODULE_API_HEADER}import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
export const ${camel}Entrypoint = defineTenantModuleEntrypoint({ access: 'read', authorization: { kind: 'protected' }, entrypointKey: 'inventory.stock.api.${name}', moduleKey: 'inventory.stock', role: 'api' });
export const ${camel}Read = defineRead({ accessDeclaration: { key: 'inventory.stock.api.${name}.read', kind: 'read', modes: ['run'], placement: { group: 'stock', level: 'basic' }, risk: 'routine', selectors: [] }, accessKind: 'list', entrypoint: ${camel}Entrypoint, inputSchema: ${type}RequestSchema, resultSchema: ${type}ResponseSchema, legalEntityScope: 'optional', owningModuleKey: 'inventory.stock', policies: [], readKey: 'inventory.stock.api.${name}', schemaVersion: '1' }, () => Effect.succeed({}), () => Layer.empty);`;

export const assertRejectedSources = Effect.fn(function* rejectGovernedSources(
  root: string,
  file: string,
  sources: readonly string[],
  expected: RegExp,
) {
  for (const [index, source] of sources.entries()) {
    yield* write(root, file, source);
    expect(String(yield* Effect.flip(checkModuleEntrypointBoundaries(root))), `invalid source ${index}`).toMatch(
      expected,
    );
  }
});

/**
 * The manifest of every package of the workspace under `folders`: a module (`verticals`), a contract or a library
 * package. Held without its files, a package is named, never read: an `@app/…` specifier of a copied module resolves
 * through its `exports`, so a tree copied from a few folders still names the workspace's packages.
 */
export const readWorkspaceManifests = (root: string, folders: readonly string[]) =>
  Effect.promise(async () => {
    const listed = await Promise.all(
      folders.map(async (folder) => {
        const entries = await readdir(path.join(root, folder), { withFileTypes: true });
        return entries.filter((entry) => entry.isDirectory()).map((entry) => `${folder}/${entry.name}/package.json`);
      }),
    );
    const manifests = await Promise.all(
      listed
        .flat()
        .map(async (file) => [file, await readFile(path.join(root, file), 'utf-8').catch(() => '')] as const),
    );
    return manifests.filter(([, source]) => source !== '');
  });

/**
 * The manifest of every module of the workspace but `copied`: an `@app/…` specifier of a copied module names them,
 * and resolves through their `exports`.
 */
const writeNamedModuleManifests = Effect.fn(function* writeNamedModuleManifests(
  root: string,
  copied: readonly string[],
) {
  const held = new Set(copied.map((folder) => `${folder}/package.json`));
  for (const [file, source] of yield* readWorkspaceManifests(path.resolve(import.meta.dirname, '../..'), [
    'verticals',
  ])) {
    if (!held.has(file)) {
      yield* write(root, file, source);
    }
  }
});

/** Each copied package linked as the workspace links it, under its folder's name, unless the fixture linked it already. */
const linkWorkspacePackages = Effect.fn(function* linkWorkspacePackages(root: string, folders: readonly string[]) {
  const links = path.join(root, APP_PACKAGE_LINK_DIRECTORY);
  yield* Effect.promise(async () => await mkdir(links, { recursive: true }));
  const linked = new Set(yield* Effect.promise(async () => await readdir(links)));
  for (const folder of folders) {
    if (!linked.has(path.basename(folder))) {
      yield* Effect.promise(
        async () => await symlink(path.join(root, folder), path.join(links, path.basename(folder)), 'dir'),
      );
    }
  }
});

export const makeFixture = Effect.fn(function* mergedScenario1(includeParty = false) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(async () => await mkdtemp(path.join(os.tmpdir(), 'ontos-module-entrypoints-'))),
    (directory) => Effect.promise(async () => await rm(directory, { force: true, recursive: true })),
  );
  // The workspace's library packages, which every module's `@app/…` specifiers resolve through; a contract package
  // names an owner module the fixture's topology may not know.
  const packages = yield* readWorkspaceManifests(path.resolve(import.meta.dirname, '../..'), ['packages']);
  for (const [file, source] of packages.filter(([, manifest]) => !manifest.includes('"ontosContractOwner"'))) {
    yield* write(root, file, source);
  }
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        ...(includeParty === true ? [{ id: PARTY_DEPLOYMENT_ID, path: PARTY_VERTICAL_PATH }] : []),
      ],
    }),
  );
  yield* write(root, `${INVENTORY_VERTICAL_PATH}/package.json`, JSON.stringify({ name: INVENTORY_PACKAGE_SPECIFIER }));
  yield* write(
    root,
    'apps/shell-super-app/src/routes/home/route.meta.ts',
    `
import { defineSystemModuleEntrypoint } from '@app/core-runtime';
export const routeMeta = { ownerAppId: 'shell-super-app', entrypoint: defineSystemModuleEntrypoint({ access: 'read', authorization: { kind: 'public' }, entrypointKey: 'shell-super-app.page.home', moduleKey: 'shell-super-app', role: 'page' }) };
`,
  );
  yield* write(
    root,
    'apps/shell-super-app/src/routes/ultramodern-route-metadata.ts',
    `import { routeMeta as route0 } from './home/route.meta';
import { routeMeta as route1 } from './[lang]/$/route.meta';`,
  );
  yield* write(root, CANONICAL_MODULE_ROUTE, CANONICAL_ROUTE_SOURCE);
  yield* write(root, 'apps/shell-super-app/modern.config.ts', 'export const app = true;');
  yield* write(root, 'apps/shell-super-app/src/routes/[lang]/$.tsx', 'export const CanonicalModuleRoute = true;');
  yield* write(root, CANONICAL_MODULE_LOADER, CANONICAL_LOADER_FIXTURE);
  yield* write(root, CANONICAL_MODULE_CLIENT_LOADER, CANONICAL_LOADER_FIXTURE);
  yield* write(
    root,
    'apps/shell-super-app/shared/api.ts',
    `import { GatewayContextApiGroup } from '@app/shared-contracts';
import { StorefrontClientTokenApiGroup } from '@app/shared-contracts/storefront-client-token';
export const ShellAuthenticationApi = HttpApi.make('shell').add(GatewayContextApiGroup).add(ShellBrowserApi.groups.apiKeyGatewayRead).add(ShellBrowserApi.groups.documentGateway).add(ShellBrowserApi.groups.documentContext).add(StorefrontClientTokenApiGroup.middleware(StorefrontClientTokenBoundary));
export const paths = ['/shell-super-app-api/auth/gateway-context', '/shell-super-app-api/auth/api-key/gateway-context', '/shell-super-app-api/auth/delegated/gateway-context'];`,
  );
  yield* write(
    root,
    'apps/shell-super-app/api/index.ts',
    `export const gatewayContextLive = HttpApiBuilder.group(ShellAuthenticationApi, 'gatewayContext', (handlers) => handlers
  .handle('issueGatewayContext', () => Effect.void)
  .handle('issueApiKeyGatewayContext', () => Effect.void)
  .handle('issueDelegatedGatewayContext', () => Effect.void));
export const storefrontClientTokenLive = HttpApiBuilder.group(ShellAuthenticationApi, 'storefrontClientToken', (handlers) => handlers
  .handle('issueStorefrontClientToken', () => Effect.void));
// Demo exception 6: the demo's capability issuers are mounted in their own handler groups.
const apiKeyGatewayReadLive = HttpApiBuilder.group(ShellAuthenticationApi, 'apiKeyGatewayRead', (handlers) => handlers.handle('readWithApiKeyGatewayContext', () => Effect.void));
const documentGatewayLive = HttpApiBuilder.group(ShellAuthenticationApi, 'documentGateway', (handlers) => handlers.handle('issueDocumentGatewayContexts', () => Effect.void));
const documentContextLive = HttpApiBuilder.group(ShellAuthenticationApi, 'documentContext', (handlers) => handlers.handle('documentContext', () => Effect.void));`,
  );
  yield* write(
    root,
    'apps/shell-super-app/shared/document-gateway-api.ts',
    `export const DocumentGatewayApiGroup = HttpApiGroup.make('documentGateway').add(HttpApiEndpoint.post('issueDocumentGatewayContexts', '/auth/gateway-contexts', {}));`,
  );
  yield* write(
    root,
    'apps/shell-super-app/shared/browser-api.ts',
    `export const ShellDocumentContextApiGroup = HttpApiGroup.make('documentContext').add(HttpApiEndpoint.post('documentContext', '/shell/document-context', {}));`,
  );
  yield* write(
    root,
    'verticals/inventory-stock/src/routes/orders/route.meta.ts',
    `
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
export const routeMeta = { moduleId: 'inventory.stock', ownerAppId: 'inventory-stock', entrypoint: defineTenantModuleEntrypoint({ access: 'read', authorization: { kind: 'protected' }, entrypointKey: 'inventory.stock.page.orders', moduleKey: 'inventory.stock', role: 'page' }) };
`,
  );
  yield* write(
    root,
    'verticals/inventory-stock/src/routes/ultramodern-route-metadata.ts',
    `import { routeMeta as route0 } from './orders/route.meta';`,
  );
  yield* write(root, ACTION_FILE, validAction);
  yield* write(root, WORKER_FILE, validWorker);
  // The shell's gateway contract, as the workspace holds it.
  yield* write(
    root,
    GATEWAY_CONTRACT_FILE,
    yield* Effect.promise(async () => await readFile(path.join(WORKSPACE_ROOT, GATEWAY_CONTRACT_FILE), 'utf-8')),
  );
  yield* write(
    root,
    STOREFRONT_TOKEN_CONTRACT_FILE,
    yield* Effect.promise(
      async () => await readFile(path.join(WORKSPACE_ROOT, STOREFRONT_TOKEN_CONTRACT_FILE), 'utf-8'),
    ),
  );
  return root;
});

export const ENGAGEMENT_ACTION_DIRECTORY = 'verticals/party-registry/src/actions';

export const ENGAGEMENT_REGISTRATION_FILE = `${ENGAGEMENT_ACTION_DIRECTORY}/engagement-lifecycle-registration.ts`;

export const ENGAGEMENT_ACTIONS = [
  'archive-organization-engagement',
  'archive-person-engagement',
  'unarchive-organization-engagement',
  'unarchive-person-engagement',
] as const;

export const ENGAGEMENT_ACTION_FILE = `${ENGAGEMENT_ACTION_DIRECTORY}/${ENGAGEMENT_ACTIONS[0]}.action.ts`;

export const ENGAGEMENT_REJECTION = /governed action\/write entrypoint|protected authorization/u;

export const writeEngagementLifecycleFixture = Effect.fn(function* mergedScenario2(root: string) {
  yield* Effect.all(
    [
      ENGAGEMENT_REGISTRATION_FILE,
      ...ENGAGEMENT_ACTIONS.map((action) => `${ENGAGEMENT_ACTION_DIRECTORY}/${action}.action.ts`),
    ].map(
      Effect.fn(function* mergedScenario1(file) {
        const source = yield* Effect.promise(
          async () => await readFile(path.resolve(import.meta.dirname, '../..', file), 'utf-8'),
        );
        yield* write(root, file, source);
      }),
    ),
    { concurrency: 'unbounded' },
  );
});

export const EngagementInventorySchema = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        authorization: Schema.Struct({
          kind: Schema.String,
        }),
        deployment: Schema.String,
        entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')),
        owner: Schema.String,
        surface: Schema.String,
      }),
    ),
  }),
);

export const writeGovernedModuleApi = Effect.fn(function* mergedScenario1(root: string) {
  const vertical = INVENTORY_VERTICAL_PATH;
  const header = MODULE_API_HEADER;
  yield* write(
    root,
    `${vertical}/shared/api.ts`,
    `import { HttpApi, HttpApiEndpoint } from 'effect/http-api';
import { identity } from 'effect';
// <generated-governed-http-api-imports>
import { StockListApi } from './apis/stock-list.ts';
// </generated-governed-http-api-imports>
export const endpoint = HttpApiEndpoint.post('listStock', '/stock/list');
export const api = HttpApi.make('InventoryApi')
  // <generated-governed-http-api-additions>
  .addHttpApi(StockListApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);
`,
  );
  yield* write(
    root,
    `${vertical}/shared/apis/stock-list.ts`,
    moduleContractFixture(STOCK_LIST_STEM, 'StockList', 'stockList'),
  );
  yield* write(
    root,
    `${vertical}/src/api/stock-list.read.ts`,
    moduleReadFixture(STOCK_LIST_STEM, 'StockList', 'stockList'),
  );
  yield* write(
    root,
    `${vertical}/src/api/stock-list-client.ts`,
    governedClientFixture({
      apiValue: 'StockListApi',
      authorizedOperation: 'executeStockListWithAuthorization',
      clientHelper: 'stockListClient',
      contractImport: STOCK_LIST_CLIENT_CONTRACT_IMPORT,
      endpointGroup: 'stockList',
      generatedHeader: header,
      invocationKind: MODULE_API_KIND,
      publicOperation: 'executeStockList',
    }),
  );
  yield* write(
    root,
    `${vertical}/api/stock-list-read-server.ts`,
    governedServerFixture({
      apiValue: 'StockListApi',
      contractImport: STOCK_LIST_SERVER_CONTRACT_IMPORT,
      exportedName: 'stockListReadApiLive',
      generatedHeader: header,
      group: 'stockList',
      readValue: 'stockListRead',
    }),
  );
  yield* write(
    root,
    `${vertical}/api/index.ts`,
    `import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { makeReadRuntimeLive } from '@app/core-runtime';
import { ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { inventoryStockRegistration } from '../vertical.registration.ts';
// <generated-governed-http-handler-imports>
import { stockListReadApiLive } from './stock-list-read-server.ts';
// </generated-governed-http-handler-imports>
const governedReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, inventoryStockRegistration).pipe(GovernedReadLayer.provide(governedReadRuntimeDependenciesLive));
const handlersLive = Layer.mergeAll(
  // <generated-governed-http-handler-layers>
  stockListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
);
export default assembleEffectBffRuntime({ api, handlers: handlersLive });`,
  );
  yield* write(
    root,
    `${vertical}/shared/ultramodern-build.ts`,
    "export const ultramodernDeliveryUnit = 'inventory-stock';\n",
  );
  yield* write(
    root,
    `${vertical}/api/auth/action-principal.ts`,
    `// @generated by OntOS Codesmith MicroVertical Action Boundary v1
// @ontos-action-boundary-owner inventory-stock
import { makeMicroverticalHttpPrincipalAuthentication } from '@app/core-runtime/http/principal-authentication';
const verifyOperationPrincipal = true;
export const authenticateOperationPrincipal = makeMicroverticalHttpPrincipalAuthentication(verifyOperationPrincipal);`,
  );
  yield* write(
    root,
    `${vertical}/src/api/action-gateway.ts`,
    `// @generated by OntOS Codesmith MicroVertical Action Boundary v1
// @ontos-action-boundary-owner inventory-stock
import { issueGatewayContext, makeOperationGateway as makeSharedOperationGateway } from '@app/shared-contracts';
import type { GatewayContextClientError, OperationGatewayIssuer as SharedOperationGatewayIssuer } from '@app/shared-contracts';
export const ACTION_GATEWAY_AUDIENCE = 'inventory-stock' as const;
export type OperationGatewayIssuer = SharedOperationGatewayIssuer<typeof ACTION_GATEWAY_AUDIENCE, GatewayContextClientError>;
export const makeOperationGateway = (acquire: OperationGatewayIssuer = issueGatewayContext) =>
  makeSharedOperationGateway(ACTION_GATEWAY_AUDIENCE, acquire);
export const operationGateway = makeOperationGateway();`,
  );
  yield* write(
    root,
    `${vertical}/vertical.manifest.ts`,
    `// @ontos-module-id inventory.stock
// <generated-module-manifest-imports>
import { StockListApi } from './shared/apis/stock-list.ts';
// </generated-module-manifest-imports>
export const manifest = {
  api: {
    // <generated-module-manifest-apis>
    'stock-list': StockListApi,
    // </generated-module-manifest-apis>
  },
  reports: [
    // <generated-module-manifest-reports>
    // </generated-module-manifest-reports>
  ],
  search: [
    // <generated-module-manifest-search>
    // </generated-module-manifest-search>
  ],
  shellContributions: {
    reports: [
      // <generated-module-shell-reports>
      // </generated-module-shell-reports>
    ],
    search: [
      // <generated-module-shell-search>
      // </generated-module-shell-search>
    ],
  },
};`,
  );
  yield* write(
    root,
    INVENTORY_REGISTRATION_PATH,
    `export const inventoryStockRegistration = { entrypoints: {
  api: {
    // <generated-module-registration-apis>
    'stock-list': () => import('./src/api/stock-list-client.ts'),
    // </generated-module-registration-apis>
  },
  reports: {
    // <generated-module-registration-reports>
    // </generated-module-registration-reports>
  },
  search: {
    // <generated-module-registration-search>
    // </generated-module-registration-search>
  },
} };
// <generated-public-component-registrations>
// </generated-public-component-registrations>
// <generated-search-registrations>
// </generated-search-registrations>
// <generated-report-registrations>
// </generated-report-registrations>`,
  );
});

export const violations = [
  {
    expected: /raw loadRemote.*approved Shell module-entrypoint loader/u,
    file: 'apps/shell-super-app/src/raw-remote.ts',
    source: `loadRemote /* bypass attempt */ ('inventory/Widget');`,
  },
  {
    expected: /cross-vertical private imports.*gateway/u,
    file: 'verticals/inventory-stock/src/private-import.ts',
    source: `import value from /* bypass attempt */ '@app/billing/src/handlers/private.ts';`,
  },
  {
    expected: /private handler accessors.*module-state gate/u,
    file: 'apps/shell-super-app/src/direct-handler.ts',
    source: `getActionHandler /* bypass attempt */ (registration);`,
  },
  {
    expected: /module APIs require an approved Codesmith generator.*ModuleEntrypointGateway/u,
    file: 'verticals/inventory-stock/shared/api.ts',
    source: `export const endpoint = HttpApiEndpoint /* bypass attempt */ .make('orders');`,
  },
  {
    expected: /public components, search, and reports require an approved Codesmith generator/u,
    file: 'verticals/inventory-stock/src/public-components/card.tsx',
    source: `export const Card = () => null;`,
  },
  {
    expected: /public components, search, and reports require an approved Codesmith generator/u,
    file: 'verticals/inventory-stock/src/search/orders.ts',
    source: `export const search = true;`,
  },
  {
    expected: /public components, search, and reports require an approved Codesmith generator/u,
    file: 'verticals/inventory-stock/src/reports/orders.ts',
    source: `export const report = true;`,
  },
  {
    expected: /eager remote implementation imports.*lazy thunk/u,
    file: 'verticals/inventory-stock/src/eager.ts',
    source: `import Widget from /* bypass attempt */ 'inventory/remote/Widget';`,
  },
  {
    expected: /package exports must not publish private/u,
    file: 'verticals/inventory-stock/package.json',
    source: `{"exports":{"./private":"./src/db/schema.ts"}}`,
  },
  {
    expected: /reserved generated-public-component-registrations slots/u,
    file: INVENTORY_REGISTRATION_PATH,
    source: `export const registration = {};`,
  },
  {
    expected: /Core may export only module-entrypoint descriptors/u,
    file: 'packages/core-runtime/src/index.ts',
    source: `export { makeModuleStateSnapshot } from './modules/module-state-gate.ts';`,
  },
] as const;

export const partyResourceSource = `// @generated by OntOS Codesmith Resource v1
// @ontos-resource-owner party.registry
// @ontos-resource-slug party
import type { OntosResourceType } from '@app/core-runtime';
import { Schema } from 'effect';

export const PartyRefSchema = Schema.Struct({
  moduleId: Schema.Literal('${PARTY_MODULE_ID}'),
  resourceId: Schema.String,
  resourceType: Schema.Literal('party.registry.party'),
  tenantId: Schema.String,
});
export type PartyRef = typeof PartyRefSchema.Type;
export const partyResourceDescriptor = {
  capabilities: {
    graphVisible: false,
    linkable: true,
    mediaAttachable: false,
    searchable: true,
    timelineVisible: true,
  },
  description: 'Party resource.',
  key: 'party.registry.party',
  label: 'Party',
  owningModuleId: '${PARTY_MODULE_ID}',
} as const satisfies OntosResourceType;
`;

export const partyPackage = {
  exports: {
    '.': './src/index.ts',
    './api': './shared/api.ts',
    './outbox/party-created': './shared/outbox/party-created.ts',
    './resources/party': PARTY_RESOURCE_SOURCE_PATH,
    [PARTY_API_CLIENT_EXPORT]: PARTY_CLIENT_SOURCE_PATH,
  },
  modernjs: {
    apiRuntime: 'effect',
    appId: PARTY_DEPLOYMENT_ID,
    ontosModule: { manifest: PARTY_MANIFEST_PATH, moduleId: PARTY_MODULE_ID },
  },
  name: PARTY_PACKAGE_NAME,
};

export const partyClientSource = `import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { partyRegistryApiContract } from '../../shared/api.ts';
import { executePartyDetail } from './party-detail-client.ts';
export * from './party-detail-client.ts';
export const partyRegistryClient = { executePartyDetail };
void Effect;
void makeEffectHttpApiClient;
void partyRegistryApiContract;
`;

export const generatedPartyDetailClientSource = `${MODULE_API_HEADER}export const executePartyDetail = true;
`;

export const generatedPartyCommandClientSource = `// @generated by OntOS Codesmith MicroVertical Command Client v1
// @ontos-command-client-owner party-registry
export const executeCreateParty = true;
`;

export const generatedPartyActionHttpClientSource = `// @generated by OntOS Codesmith Action HTTP v1
// @ontos-action-http-owner party.registry
// @ontos-action-http-slug archive-party
export const executeArchiveParty = true;
`;

export const assertPublishedPartyUsage = (
  overrides: Partial<Parameters<typeof assertPublishedCrossMicroVerticalContractUsage>[0]> = {},
) =>
  assertPublishedCrossMicroVerticalContractUsage({
    dependencyDeclared: true,
    dependencyPackageJson: partyPackage,
    dependencyPackageName: PARTY_PACKAGE_NAME,
    moduleSpecifiers: ['@app/party-registry/resources/party'],
    projectReferenceDeclared: true,
    readExportSource: () => partyResourceSource,
    ...overrides,
  });

export const partyManifestSource = `// @generated by OntOS Codesmith Module Contract v1
// @ontos-deployment-app-id party-registry
// @ontos-module-id party.registry
export const manifest = defineOntosModuleManifest({ module: { id: '${PARTY_MODULE_ID}' } });
`;

export const partyOutboxSource = `// @generated by OntOS Codesmith Outbox Message Contract v1
// @ontos-outbox-producer party.registry
// @ontos-outbox-topic party.registry.party-created.v1
import { Schema } from 'effect';
export const OutboxPayloadSchema = Schema.Struct({ partyId: Schema.String });
export const outboxProducerModuleKey = '${PARTY_MODULE_ID}' as const;
`;

export const UNMOUNTED_ISSUER_ENDPOINT = "post('unusedNeighbor'";
export const UNRECOGNIZED_ISSUER_PATH = "'/auth/tampered'";

/** The sources of one workspace folder as `[relative path, text]` pairs, for byte-for-byte tree comparisons. */
export const readPricingSourceTree = (root: string, folder: string) => {
  const excluded = new Set([
    'node_modules',
    '.git',
    '.codex',
    '.modern',
    '.modernjs',
    '.output',
    'dist',
    'coverage',
    'repos',
  ]);
  const readSources = async (directory: string): Promise<readonly (readonly [string, string])[]> => {
    const files = await readdir(directory, { withFileTypes: true });
    const children = await Promise.all(
      files.map(async (file): Promise<readonly (readonly [string, string])[]> => {
        const absolute = path.join(directory, file.name);
        if (file.isDirectory() && !excluded.has(file.name)) {
          return await readSources(absolute);
        }
        return file.isFile() && /\.(?:ts|json)$/u.test(file.name)
          ? [[path.relative(root, absolute).split(path.sep).join('/'), await readFile(absolute, 'utf-8')]]
          : [];
      }),
    );
    return children.flat();
  };
  return Effect.promise(async () => await readSources(path.join(root, folder)));
};

const ValueContractManifestSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.String),
  ontosContractOwner: Schema.Struct({
    appId: PublicContractOwnerAppIdSchema,
    moduleApis: Schema.Array(Schema.String),
    moduleId: PublicContractOwnerModuleIdSchema,
    packageName: Schema.String,
  }),
});

/**
 * A value-publication fixture holds the package's non-API exports and their real relative-source closure.
 * Its manifest describes that same subset; package reads and their clients belong to owner-runtime fixtures.
 */
export const readValueContractPackage = Effect.fn(function* valueContractPackage(root: string, folder: string) {
  const sources = new Map(yield* readPricingSourceTree(root, folder));
  const manifestPath = `${folder}/package.json`;
  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
    sources.get(manifestPath) ?? '',
  );
  const { exports, ontosContractOwner } = Schema.decodeUnknownSync(ValueContractManifestSchema)(manifest);
  const apiExports = new Set(ontosContractOwner.moduleApis.flatMap((name) => [`./${name}`, `./${name}/client`]));
  const valueExports = Object.fromEntries(Object.entries(exports).filter(([name]) => !apiExports.has(name)));
  const held = new Map<string, string>([
    [
      manifestPath,
      JSON.stringify({
        ...manifest,
        exports: valueExports,
        ontosContractOwner: { ...ontosContractOwner, moduleApis: [] },
      }),
    ],
  ]);
  const pending = Object.values(valueExports).map((target) => path.posix.join(folder, target));
  for (const file of pending) {
    if (held.has(file)) {
      continue;
    }
    const source = sources.get(file);
    if (source === undefined) {
      throw new Error(`Value contract fixture is missing ${file}`);
    }
    held.set(file, source);
    for (const specifier of specifiersOf(source).filter((candidate) => candidate.startsWith('.'))) {
      const target = bundlerCandidates(path.posix.join(path.posix.dirname(file), specifier)).find((candidate) =>
        sources.has(candidate),
      );
      if (target === undefined) {
        throw new Error(`Value contract fixture cannot resolve ${specifier} from ${file}`);
      }
      pending.push(target);
    }
  }
  return [...held];
});

/**
 * The schema-only contracts packages Privacy reaches Communications' Owner Coverage and its own eligibility and
 * owner-outcome contracts through. Privacy mounts and registers its package reads from them and its owner inventory
 * declares its governed call against them, so a fixture that judges Privacy's seam needs their manifests and sources.
 */
export const readPublishedContractPackages = Effect.fn(function* publishedContractPackages(root: string) {
  const sources: (readonly [string, string])[] = [];
  for (const folder of PUBLISHED_CONTRACT_PACKAGE_PATHS) {
    sources.push(...(yield* readPricingSourceTree(root, folder)));
  }
  return sources;
});

export const PROTECTED_READ_AUTHORIZATION = "  authorization: { kind: 'protected' },";
export const NON_PROTECTED_READ_AUTHORIZATION = "  authorization: { kind: 'authenticated_principal' },";
/** One top-level carrier property of a descriptor literal, from its opening line to its closing line. */
export const carrierBlock = (name: string) => new RegExp(`^    ${name}: \\{\\n[\\s\\S]*?^    \\},\\n`, 'mu');

export const RESOLVED_OWNER_CONSUMER = 'verticals/inventory-stock/src/ownership-consumer.ts';
export const RESOLVED_FOREIGN_HANDLER = 'verticals/party-registry/src/handlers/private.ts';
export const RENAMED_CONTRACTS_PACKAGE = '@contracts/renamed-party';

export const makeResolvedOwnerFixture = Effect.fn(function* resolvedOwnerFixture() {
  const root = yield* makeFixture(true);
  yield* write(root, WORKSPACE_MANIFEST_PATH, 'packages:\n  - verticals/*\n');
  yield* write(
    root,
    `${INVENTORY_VERTICAL_PATH}/package.json`,
    JSON.stringify({
      dependencies: { [RENAMED_CONTRACTS_PACKAGE]: WORKSPACE_DEPENDENCY_VERSION },
      name: INVENTORY_PACKAGE_SPECIFIER,
    }),
  );
  yield* write(
    root,
    `${INVENTORY_VERTICAL_PATH}/tsconfig.json`,
    JSON.stringify({ references: [{ path: '../party-registry' }] }),
  );
  yield* write(
    root,
    'verticals/party-registry/package.json',
    JSON.stringify({
      ...partyPackage,
      exports: {
        './contracts': './shared/contracts.ts',
        './resources/party': PARTY_RESOURCE_SOURCE_PATH,
      },
      name: RENAMED_CONTRACTS_PACKAGE,
    }),
  );
  yield* write(
    root,
    RESOLVED_FOREIGN_HANDLER,
    'export const executePrivate = () => true;\nexport interface PrivateInput { readonly secret: string }\n',
  );
  yield* write(root, 'verticals/party-registry/workers/private.ts', 'export const executePrivate = () => true;\n');
  yield* write(
    root,
    'verticals/party-registry/vertical.registration.ts',
    `export const executePrivate = () => true;
// <generated-public-component-registrations>
// </generated-public-component-registrations>
// <generated-search-registrations>
// </generated-search-registrations>
// <generated-report-registrations>
// </generated-report-registrations>
`,
  );
  yield* write(
    root,
    'verticals/party-registry/shared/contracts.ts',
    "export { executePrivate } from './contract-inner.ts';\nexport type { PrivateInput } from './contract-inner.ts';\n",
  );
  yield* write(
    root,
    'verticals/party-registry/shared/contract-inner.ts',
    "export { executePrivate } from '../src/handlers/private.ts';\nexport type { PrivateInput } from '../src/handlers/private.ts';\n",
  );
  yield* write(root, 'verticals/party-registry/shared/resources/party.ts', partyResourceSource);
  yield* Effect.tryPromise(async () => await mkdir(path.join(root, 'node_modules/@contracts'), { recursive: true }));
  yield* Effect.tryPromise(
    async () =>
      await symlink(
        path.join(root, PARTY_VERTICAL_PATH),
        path.join(root, 'node_modules', RENAMED_CONTRACTS_PACKAGE),
        'dir',
      ),
  );
  return root;
});

export const INVENTORY_BACKEND_CONTRACT = 'verticals/inventory/shared/domain/inventory-backend-configuration.ts';
export const INVENTORY_SCHEMA_CONSUMER = 'apps/shell-super-app/src/api/inventory-public-schema.ts';
export const makeSelectedInventoryFixture = Effect.fn(function* selectedInventoryFixture() {
  const root = yield* makeFixture();
  yield* write(root, WORKSPACE_MANIFEST_PATH, 'packages:\n  - verticals/*\n');
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: 'inventory', path: 'verticals/inventory' },
      ],
    }),
  );
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({ dependencies: { '@app/inventory': WORKSPACE_DEPENDENCY_VERSION }, name: SHELL_PACKAGE_SPECIFIER }),
  );
  const manifest = yield* Effect.promise(
    async () =>
      await readFile(path.resolve(import.meta.dirname, '../../verticals/inventory/vertical.manifest.ts'), 'utf-8'),
  );
  yield* write(root, 'verticals/inventory/vertical.manifest.ts', `${manifest.split('\n').slice(0, 3).join('\n')}\n`);
  const pending = [INVENTORY_BACKEND_CONTRACT, 'verticals/inventory/package.json'];
  const copied = new Set<string>();
  for (const file of pending) {
    if (copied.has(file)) {
      continue;
    }
    copied.add(file);
    const source = yield* Effect.promise(
      async () => await readFile(path.resolve(import.meta.dirname, '../..', file), 'utf-8'),
    );
    yield* write(root, file, source);
    for (const match of source.matchAll(/\bfrom\s*['"](?<specifier>\.[^'"]+)['"]/gu)) {
      const specifier = match.groups?.['specifier'];
      if (specifier !== undefined) {
        pending.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
      }
    }
  }
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  yield* Effect.promise(
    async () =>
      await symlink(path.join(root, 'verticals/inventory'), path.join(root, 'node_modules/@app/inventory'), 'dir'),
  );
  return root;
});

export const PORTAL_PUBLIC_SCHEMA = 'verticals/commerce-customer-context/shared/portal-auth-contracts.ts';
export const PORTAL_PUBLIC_CLIENT = 'verticals/commerce-customer-context/src/api/portal-auth-verification/client.ts';
export const PORTAL_SHELL_CONSUMER = 'apps/shell-super-app/api/auth/commerce-external-identity.ts';
export const makePortalPublicRoleFixture = Effect.fn(function* portalPublicRoleFixture() {
  const root = yield* makeFixture();
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: CUSTOMER_CONTEXT_DEPLOYMENT_ID, path: CUSTOMER_CONTEXT_VERTICAL_PATH },
      ],
    }),
  );
  for (const file of [
    SHELL_PACKAGE_JSON_PATH,
    SHELL_TSCONFIG_PATH,
    'packages/core-runtime/package.json',
    'packages/core-runtime/src/auth/external-identity-contracts.ts',
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    SHARED_PROBLEM_DETAILS_SOURCE_PATH,
    'verticals/commerce-customer-context/package.json',
    'verticals/commerce-customer-context/shared/deployment-paths.ts',
    PORTAL_PUBLIC_SCHEMA,
    'verticals/commerce-customer-context/shared/portal-auth-verification.ts',
    PORTAL_PUBLIC_CLIENT,
    'verticals/commerce-customer-context/src/api/portal-auth-verification/client-errors.ts',
    'verticals/commerce-customer-context/src/api/portal-auth-verification/client-configuration.ts',
    'verticals/commerce-customer-context/src/api/portal-auth-verification/workload-assertion.ts',
  ]) {
    yield* write(
      root,
      file,
      yield* Effect.promise(async () => await readFile(path.resolve(import.meta.dirname, '../..', file), 'utf-8')),
    );
  }
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  for (const [name, target] of [
    ['core-runtime', CORE_RUNTIME_PATH],
    [SHARED_CONTRACTS_WORKSPACE_NAME, SHARED_CONTRACTS_WORKSPACE_PATH],
    [CUSTOMER_CONTEXT_DEPLOYMENT_ID, CUSTOMER_CONTEXT_VERTICAL_PATH],
  ] as const) {
    yield* Effect.promise(
      async () => await symlink(path.join(root, target), path.join(root, APP_PACKAGE_LINK_DIRECTORY, name), 'dir'),
    );
  }
  yield* write(
    root,
    PORTAL_SHELL_CONSUMER,
    "import { COMMERCE_ADMISSION_DEADLINE_MS } from '@app/commerce-customer-context/portal-auth/contracts';\nimport { commercePortalAuthVerificationClientLive } from '@app/commerce-customer-context/portal-auth/verification/client';\n",
  );
  return root;
});

export const CATALOG_SELECTION_CONTRACT =
  'packages/catalog-selection-contracts/src/domain/catalog-selection-evidence.ts';

export const makeActualCatalogSelectionFixture = Effect.fn(function* actualCatalogSelectionFixture(
  extraSource?: string,
) {
  const root = yield* makeFixture();
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: 'catalog', path: CATALOG_VERTICAL_PATH },
      ],
    }),
  );
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({
      dependencies: {
        '@app/catalog': WORKSPACE_DEPENDENCY_VERSION,
        '@app/catalog-selection-contracts': WORKSPACE_DEPENDENCY_VERSION,
      },
      name: SHELL_PACKAGE_SPECIFIER,
    }),
  );
  const workspace = path.resolve(import.meta.dirname, '../..');
  const manifest = yield* Effect.promise(
    async () => await readFile(path.join(workspace, 'verticals/catalog/vertical.manifest.ts'), 'utf-8'),
  );
  yield* write(root, 'verticals/catalog/vertical.manifest.ts', `${manifest.split('\n').slice(0, 3).join('\n')}\n`);
  // The published value closure is copied below; its Quantity handoff imports @app/shared-contracts.
  const pending = [
    ...(extraSource === undefined ? [] : [extraSource]),
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    'packages/shared-contracts/src/index.ts',
    'verticals/catalog/package.json',
  ];
  const copied = new Set<string>();
  for (const file of pending) {
    if (copied.has(file)) {
      continue;
    }
    copied.add(file);
    const source = yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8'));
    yield* write(root, file, source);
    for (const match of source.matchAll(/\bfrom\s*['"](?<specifier>\.[^'"]+)['"]/gu)) {
      const specifier = match.groups?.['specifier'];
      if (specifier !== undefined) {
        pending.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
      }
    }
  }
  const kernel = yield* readValueContractPackage(workspace, CATALOG_SELECTION_PACKAGE_PATH);
  for (const [file, source] of kernel) {
    yield* write(root, file, source);
  }
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  for (const [name, target] of [
    ['catalog', CATALOG_VERTICAL_PATH],
    ['catalog-selection-contracts', 'packages/catalog-selection-contracts'],
    [SHARED_CONTRACTS_WORKSPACE_NAME, SHARED_CONTRACTS_WORKSPACE_PATH],
  ] as const) {
    yield* Effect.promise(
      async () => await symlink(path.join(root, target), path.join(root, APP_PACKAGE_LINK_DIRECTORY, name), 'dir'),
    );
  }
  return root;
});

const CORE_SDK_SOURCE_PATH = 'packages/core-runtime/src/sdk/index.ts';

/** Generated module-api contracts export operation references built by the Core SDK's `moduleOperation`. */
const writeLinkedCoreSdk = Effect.fn(function* writeLinkedCoreSdk(root: string, workspace: string) {
  for (const file of ['packages/core-runtime/package.json', CORE_SDK_SOURCE_PATH]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, CORE_RUNTIME_PATH),
        path.join(root, APP_PACKAGE_LINK_DIRECTORY, 'core-runtime'),
        'dir',
      ),
  );
});

export const makeActualPartyClientFixture = Effect.fn(function* actualPartyClientFixture() {
  const root = yield* makeFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: PARTY_DEPLOYMENT_ID, path: PARTY_VERTICAL_PATH },
      ],
    }),
  );
  // Party Registry's resources import their identifiers from its value kernel; its module API mounts its published read.
  for (const folder of [PARTY_VERTICAL_PATH, PARTY_CONTRACTS_PACKAGE_PATH, PARTY_CURRENTNESS_CONTRACTS_PACKAGE_PATH]) {
    for (const [file, source] of yield* readPricingSourceTree(workspace, folder)) {
      yield* write(root, file, source);
    }
  }
  // The other modules Party Registry names (Privacy's client aggregate), by their manifests alone.
  yield* writeNamedModuleManifests(root, [INVENTORY_VERTICAL_PATH, PARTY_VERTICAL_PATH]);
  for (const file of [
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    SHARED_PROBLEM_DETAILS_SOURCE_PATH,
    SHARED_CLIENT_RUNTIME_SOURCE_PATH,
    PRIVACY_CONTRACTS_PACKAGE_JSON_PATH,
  ]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({
      dependencies: { [PARTY_PACKAGE_NAME]: WORKSPACE_DEPENDENCY_VERSION },
      name: SHELL_PACKAGE_SPECIFIER,
    }),
  );
  yield* write(root, SHELL_TSCONFIG_PATH, JSON.stringify({ references: [] }));
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  yield* Effect.promise(
    async () =>
      await symlink(path.join(root, PARTY_VERTICAL_PATH), path.join(root, 'node_modules/@app/party-registry'), 'dir'),
  );
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, PARTY_CONTRACTS_PACKAGE_PATH),
        path.join(root, 'node_modules/@app/party-registry-contracts'),
        'dir',
      ),
  );
  yield* linkWorkspacePackages(root, [PARTY_CURRENTNESS_CONTRACTS_PACKAGE_PATH]);
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, SHARED_CONTRACTS_WORKSPACE_PATH),
        path.join(root, SHARED_CONTRACTS_LINK_PATH),
        'dir',
      ),
  );
  yield* writeLinkedCoreSdk(root, workspace);
  return root;
});

export const makeActualQuantityClientFixture = Effect.fn(function* actualQuantityClientFixture() {
  const root = yield* makeActualCatalogSelectionFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  const sources = yield* readPricingSourceTree(workspace, CATALOG_VERTICAL_PATH);
  for (const [file, source] of sources) {
    yield* write(root, file, source);
  }
  // This fixture judges Catalog's actual API runtime, including its package read and declared foreign calls.
  for (const [file, source] of yield* readPricingSourceTree(workspace, CATALOG_SELECTION_PACKAGE_PATH)) {
    yield* write(root, file, source);
  }
  // Catalog's API seam also mounts the customer Product reads from its second contracts package.
  for (const [file, source] of yield* readPricingSourceTree(workspace, CATALOG_CUSTOMER_PRODUCT_PACKAGE_PATH)) {
    yield* write(root, file, source);
  }
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, CATALOG_CUSTOMER_PRODUCT_PACKAGE_PATH),
        path.join(root, APP_PACKAGE_LINK_DIRECTORY, path.basename(CATALOG_CUSTOMER_PRODUCT_PACKAGE_PATH)),
        'dir',
      ),
  );
  yield* writeNamedModuleManifests(root, [INVENTORY_VERTICAL_PATH, CATALOG_VERTICAL_PATH]);
  // The Catalog selection fixture already links @app/shared-contracts; the generated client needs these leaves.
  for (const file of [SHARED_PROBLEM_DETAILS_SOURCE_PATH, SHARED_CLIENT_RUNTIME_SOURCE_PATH]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  return root;
});

export const makeActualMarketClientFixture = Effect.fn(function* actualMarketClientFixture() {
  const root = yield* makeFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  const owner = 'verticals/commerce-market-catalog';
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: MARKET_DEPLOYMENT_ID, path: owner },
        { id: CUSTOMER_CONTEXT_DEPLOYMENT_ID, path: CUSTOMER_CONTEXT_VERTICAL_PATH },
        ...CUSTOMER_CONTEXT_REACH_OWNERS,
      ],
    }),
  );
  // verify-market-eligibility-v1 calls Customer Context's operation reference from its contract package, whose package
  // reads name Customer Context: the module and the contract packages and owners it reaches are copied with it.
  for (const folder of [owner, CUSTOMER_CONTEXT_VERTICAL_PATH, ...CUSTOMER_CONTEXT_REACH]) {
    for (const [file, source] of yield* readPricingSourceTree(workspace, folder)) {
      yield* write(root, file, source);
    }
  }
  for (const folder of CUSTOMER_CONTEXT_VALUE_PACKAGES) {
    for (const [file, source] of yield* readValueContractPackage(workspace, folder)) {
      yield* write(root, file, source);
    }
  }
  // The other modules the copied ones name (Party Registry names Privacy's client aggregate), by their manifests alone.
  yield* writeNamedModuleManifests(root, [
    INVENTORY_VERTICAL_PATH,
    owner,
    CUSTOMER_CONTEXT_VERTICAL_PATH,
    ...CUSTOMER_CONTEXT_REACH,
    ...CUSTOMER_CONTEXT_REACH_OWNERS.map(({ path: reached }) => reached),
  ]);
  for (const file of [
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    SHARED_PROBLEM_DETAILS_SOURCE_PATH,
    SHARED_CLIENT_RUNTIME_SOURCE_PATH,
    ...CUSTOMER_CONTEXT_PUBLISHED_PACKAGE_MANIFESTS,
  ]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({
      dependencies: { '@app/commerce-market-catalog': WORKSPACE_DEPENDENCY_VERSION },
      name: SHELL_PACKAGE_SPECIFIER,
    }),
  );
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  for (const [name, directory] of [
    [MARKET_DEPLOYMENT_ID, owner],
    [SHARED_CONTRACTS_WORKSPACE_NAME, SHARED_CONTRACTS_WORKSPACE_PATH],
  ] as const) {
    yield* Effect.promise(
      async () => await symlink(path.join(root, directory), path.join(root, APP_PACKAGE_LINK_DIRECTORY, name), 'dir'),
    );
  }
  yield* linkWorkspacePackages(root, [
    CUSTOMER_CONTEXT_VERTICAL_PATH,
    ...CUSTOMER_CONTEXT_REACH,
    ...CUSTOMER_CONTEXT_VALUE_PACKAGES,
  ]);
  yield* writeLinkedCoreSdk(root, workspace);
  return root;
});

export const makeActualPrivacyClientFixture = Effect.fn(function* actualPrivacyClientFixture() {
  const root = yield* makeFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: 'privacy', path: PRIVACY_VERTICAL_PATH },
        { id: PARTY_DEPLOYMENT_ID, path: PARTY_VERTICAL_PATH },
      ],
    }),
  );
  // Its read contracts take Party Registry's and its value kernel's, so they are copied with it, as is the contracts
  // package publishing Privacy's own reads. Communications' published Owner Coverage is held by its manifest alone.
  for (const folder of [
    PRIVACY_VERTICAL_PATH,
    PRIVACY_CONTRACTS_PACKAGE_PATH,
    PARTY_VERTICAL_PATH,
    PARTY_CONTRACTS_PACKAGE_PATH,
    PARTY_CURRENTNESS_CONTRACTS_PACKAGE_PATH,
  ]) {
    for (const [file, source] of yield* readPricingSourceTree(workspace, folder)) {
      yield* write(root, file, source);
    }
  }
  // The other modules they name, by their manifests alone.
  yield* writeNamedModuleManifests(root, [INVENTORY_VERTICAL_PATH, PRIVACY_VERTICAL_PATH, PARTY_VERTICAL_PATH]);
  for (const file of [
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    SHARED_PROBLEM_DETAILS_SOURCE_PATH,
    SHARED_CLIENT_RUNTIME_SOURCE_PATH,
    COMMUNICATIONS_CONTRACTS_PACKAGE_JSON_PATH,
  ]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({ dependencies: { '@app/privacy': WORKSPACE_DEPENDENCY_VERSION }, name: SHELL_PACKAGE_SPECIFIER }),
  );
  yield* write(root, SHELL_TSCONFIG_PATH, JSON.stringify({ references: [] }));
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  yield* Effect.promise(
    async () =>
      await symlink(path.join(root, PRIVACY_VERTICAL_PATH), path.join(root, 'node_modules/@app/privacy'), 'dir'),
  );
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, SHARED_CONTRACTS_WORKSPACE_PATH),
        path.join(root, SHARED_CONTRACTS_LINK_PATH),
        'dir',
      ),
  );
  yield* linkWorkspacePackages(root, [
    PARTY_VERTICAL_PATH,
    PARTY_CONTRACTS_PACKAGE_PATH,
    PARTY_CURRENTNESS_CONTRACTS_PACKAGE_PATH,
  ]);
  yield* writeLinkedCoreSdk(root, workspace);
  return root;
});

export const makeActualTaxClientFixture = Effect.fn(function* actualTaxClientFixture() {
  const root = yield* makeFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: 'tax', path: TAX_VERTICAL_PATH },
      ],
    }),
  );
  const sources = yield* readPricingSourceTree(workspace, TAX_VERTICAL_PATH);
  for (const [file, source] of sources) {
    yield* write(root, file, source);
  }
  for (const file of [
    SHARED_CONTRACTS_PACKAGE_JSON_PATH,
    SHARED_PROBLEM_DETAILS_SOURCE_PATH,
    SHARED_CLIENT_RUNTIME_SOURCE_PATH,
  ]) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  yield* write(
    root,
    SHELL_PACKAGE_JSON_PATH,
    JSON.stringify({ dependencies: { '@app/tax': WORKSPACE_DEPENDENCY_VERSION }, name: SHELL_PACKAGE_SPECIFIER }),
  );
  yield* write(root, SHELL_TSCONFIG_PATH, JSON.stringify({ references: [] }));
  yield* Effect.promise(async () => await mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
  yield* Effect.promise(
    async () => await symlink(path.join(root, TAX_VERTICAL_PATH), path.join(root, 'node_modules/@app/tax'), 'dir'),
  );
  yield* Effect.promise(
    async () =>
      await symlink(
        path.join(root, SHARED_CONTRACTS_WORKSPACE_PATH),
        path.join(root, SHARED_CONTRACTS_LINK_PATH),
        'dir',
      ),
  );
  return root;
});

export const CATALOG_QUANTITY_CONTRACT = 'packages/catalog-selection-contracts/src/domain/catalog-quantity-handoff.ts';

export const makeActualCustomerContextAggregateFixture = Effect.fn(function* actualCustomerContextAggregateFixture() {
  const root = yield* makePortalPublicRoleFixture();
  const workspace = path.resolve(import.meta.dirname, '../..');
  const identityClient = 'packages/shared-contracts/src/external-identity-client.ts';
  yield* write(
    root,
    identityClient,
    yield* Effect.promise(async () => await readFile(path.join(workspace, identityClient), 'utf-8')),
  );
  // The copied Catalog selection kernel names Catalog as its owner, so the topology knows that deployment. The copied
  // Payment Term and Price Group contract packages publish package reads, so their owner modules are copied too.
  yield* write(
    root,
    BOUNDARY_FIXTURE_TOPOLOGY,
    JSON.stringify({
      shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
      verticals: [
        { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
        { id: CUSTOMER_CONTEXT_DEPLOYMENT_ID, path: CUSTOMER_CONTEXT_VERTICAL_PATH },
        ...CUSTOMER_CONTEXT_REACH_OWNERS,
      ],
    }),
  );
  for (const folder of [CUSTOMER_CONTEXT_VERTICAL_PATH, ...CUSTOMER_CONTEXT_REACH]) {
    const sources = yield* readPricingSourceTree(workspace, folder);
    for (const [file, source] of sources) {
      yield* write(root, file, source);
    }
  }
  for (const folder of CUSTOMER_CONTEXT_VALUE_PACKAGES) {
    for (const [file, source] of yield* readValueContractPackage(workspace, folder)) {
      yield* write(root, file, source);
    }
  }
  // Public contracts export operation references built by the Core SDK's `moduleOperation`.
  yield* write(
    root,
    CORE_SDK_SOURCE_PATH,
    yield* Effect.promise(async () => await readFile(path.join(workspace, CORE_SDK_SOURCE_PATH), 'utf-8')),
  );
  // The other modules Customer Context names (market-bootstrap-resolution calls the Market Catalog's published
  // module-api contracts, its contracts take Party Registry's resources), by their manifests alone. A module the
  // topology names is the check's to judge whole, so only the others are held by their manifests.
  yield* writeNamedModuleManifests(root, [
    CUSTOMER_CONTEXT_VERTICAL_PATH,
    ...CUSTOMER_CONTEXT_REACH,
    ...CUSTOMER_CONTEXT_REACH_OWNERS.map(({ path: owner }) => owner),
  ]);
  for (const file of CUSTOMER_CONTEXT_PUBLISHED_PACKAGE_MANIFESTS) {
    yield* write(root, file, yield* Effect.promise(async () => await readFile(path.join(workspace, file), 'utf-8')));
  }
  // Each copied package is linked as the workspace links it, so the check resolves what Customer Context takes.
  for (const [file, source] of yield* readPricingSourceTree(workspace, SHARED_CONTRACTS_WORKSPACE_PATH)) {
    yield* write(root, file, source);
  }
  yield* linkWorkspacePackages(root, [
    CUSTOMER_CONTEXT_VERTICAL_PATH,
    ...CUSTOMER_CONTEXT_REACH,
    ...CUSTOMER_CONTEXT_VALUE_PACKAGES,
  ]);
  return root;
});
