import { NodeServices } from '@effect/platform-node';
import { Array as EffectArray, Effect, FileSystem, ManagedRuntime, Order, Path, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { parseSync } from 'oxc-parser';
import type { Expression, Program } from 'oxc-parser';
import { parse } from 'yaml';

import {
  GATEWAY_MODULE_API_KEY_VARIABLE,
  ownerRuntimeConfiguration,
  requestServiceHoldsModuleCredential,
  UNIT_RUNTIME_VALUES,
  unitApiBaseUrl,
} from './ops/owner-runtime-configuration.mts';
import {
  ASSORTMENT_REQUEST_SECRET,
  PARTY_REGISTRY_REQUEST_SECRET,
  migratorSecretReference,
  zeropsIdentityDatabaseUrl,
} from './ops/database-identity-secrets.mts';
import { readDevelopmentPorts } from './topology-development-ports.mjs';

const begin = '  # <generated-vertical-provider-deployments>';
const end = '  # </generated-vertical-provider-deployments>';
const importsBegin = '  # <generated-vertical-provider-imports>';
const importsEnd = '  # </generated-vertical-provider-imports>';
const providerRuntimeBase = 'nodejs@24';
const TopologySchema = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({ id: Schema.String }),
    verticals: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        package: Schema.String,
        path: Schema.String,
      }),
    ),
  }),
);

class ProviderDeploymentInvalid extends Schema.TaggedError<ProviderDeploymentInvalid>()('ProviderDeploymentInvalid', {
  reason: Schema.String,
}) {}

const invalid = (reason: string) => new ProviderDeploymentInvalid({ reason });

interface ProviderVertical {
  readonly id: string;
  readonly package: string;
  readonly path: string;
  readonly port: number;
  readonly requiresDataPlane: boolean;
}

/** A topology unit another provider can call inside the Zerops project network. */
interface ProviderUnit {
  readonly id: string;
  readonly port: number;
}

interface ProviderTopology {
  readonly shell?: ProviderUnit;
  readonly verticals: readonly ProviderVertical[];
}

const EnvironmentEntryOrder = Order.mapInput(Order.String, ([key]: readonly [string, string]) => key);

const SHARED_RUNTIME_DATABASE_URL = `postgresql://ontos_runtime:\${db18_password}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`;

/** Dedicated request owners receive only their own request login. */
const providerDatabaseEnvironment = (id: string): readonly (readonly [string, string])[] => {
  if (id === 'assortment') {
    return [[ASSORTMENT_REQUEST_SECRET.identity.urlKey, zeropsIdentityDatabaseUrl(ASSORTMENT_REQUEST_SECRET, id)]];
  }
  if (id === 'party-registry') {
    return [
      [PARTY_REGISTRY_REQUEST_SECRET.identity.urlKey, zeropsIdentityDatabaseUrl(PARTY_REGISTRY_REQUEST_SECRET, id)],
    ];
  }
  return [['DATABASE_URL', SHARED_RUNTIME_DATABASE_URL]];
};

const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65_535;

/** Services reach each other by Zerops hostname: the topology id without hyphens. */
const zeropsHostname = (id: string) => id.replaceAll('-', '');

/** The project-internal API base of a unit, `http://<hostname>:<port>/<unit>-api`. */
const internalApiBaseUrl = ({ id, port }: ProviderUnit) => unitApiBaseUrl(`http://${zeropsHostname(id)}:${port}`, id);

/**
 * The internal API bases one unit calls; a dependency the topology does not deploy is omitted.
 * The Outbox Worker generator reads this too, for a `worker-only` unit whose worker alone calls them.
 */
export const apiDependencyEnvironment = (
  id: string,
  units: ReadonlyMap<string, ProviderUnit>,
): readonly (readonly [string, string])[] =>
  (ownerRuntimeConfiguration(id)?.apiDependencies ?? []).flatMap(({ unitId, variable }) => {
    const unit = units.get(unitId);
    return unit === undefined ? [] : [[variable, `'${internalApiBaseUrl(unit)}'`] as const];
  });

/**
 * The internal API bases of one provider's request service. Only a deployment that holds the module
 * credential calls other modules, so a `worker-only` unit's request service receives none of them.
 */
const providerApiEnvironment = (
  id: string,
  units: ReadonlyMap<string, ProviderUnit>,
): readonly (readonly [string, string])[] => {
  const configuration = ownerRuntimeConfiguration(id);
  return configuration === undefined || !requestServiceHoldsModuleCredential(configuration)
    ? []
    : apiDependencyEnvironment(id, units);
};

const migratorReference = (key: string) => `\${${migratorSecretReference(key)}}`;

/**
 * The module credential, other credentials and per-environment values of one provider. Credentials are
 * sensitive `migrator` service secrets and the other values `migrator` variables, both referenced as
 * `${migrator_<KEY>}`, never project variables every service would inherit. A `worker-only` provider's
 * request service omits its module credential; its Outbox Worker receives it from the worker generator.
 */
const providerIdentityEnvironment = (id: string): readonly (readonly [string, string])[] => {
  const configuration = ownerRuntimeConfiguration(id);
  const unitValues = (UNIT_RUNTIME_VALUES.find(({ unitId }) => unitId === id)?.variables ?? []).map(
    (key) => [key, migratorReference(key)] as const,
  );
  return configuration === undefined
    ? unitValues
    : [
        ...(requestServiceHoldsModuleCredential(configuration)
          ? [[GATEWAY_MODULE_API_KEY_VARIABLE, migratorReference(configuration.moduleCredentialVariable)] as const]
          : []),
        ...[...configuration.credentialVariables, ...(configuration.requestServiceCredentialVariables ?? [])].map(
          (key) => [key, migratorReference(key)] as const,
        ),
        ...configuration.operatorValues.map(({ variable }) => [variable, migratorReference(variable)] as const),
        ...unitValues,
      ];
};

/** The topology units a provider can reach by internal address, keyed by topology identifier. */
const providerUnits = (topology: ProviderTopology): ReadonlyMap<string, ProviderUnit> =>
  new Map<string, ProviderUnit>(
    [...(topology.shell === undefined ? [] : [topology.shell]), ...topology.verticals].map((unit) => [unit.id, unit]),
  );

const providerConfigBindings = (program: Program) => {
  const imports = new Map<string, string>();
  const constants = new Map<string, Expression>();
  let defaultConfig: Expression | undefined;
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.importKind === 'value') {
      for (const specifier of statement.specifiers) {
        if (
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind === 'value' &&
          specifier.imported.type === 'Identifier'
        ) {
          imports.set(`${statement.source.value}:${specifier.imported.name}`, specifier.local.name);
        }
      }
    }
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      for (const variable of declaration.declarations) {
        if (variable.id.type === 'Identifier' && variable.init !== null) {
          constants.set(variable.id.name, variable.init);
        }
      }
    }
    if (
      statement.type === 'ExportDefaultDeclaration' &&
      (statement.declaration.type === 'CallExpression' || statement.declaration.type === 'Identifier')
    ) {
      defaultConfig = statement.declaration;
    }
  }
  return { constants, defaultConfig, imports };
};

/** Reads the canonical workspace policy used by the exported config, without executing owner code. */
export const readProviderDataPlaneRequirement = (source: string) =>
  Effect.gen(function* readDataPlaneRequirement() {
    const parsed = yield* Effect.try({
      catch: () => invalid('Invalid provider Modern configuration'),
      try: () => parseSync('modern.config.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' }),
    });
    if (parsed.errors.length > 0) {
      return yield* invalid('Invalid provider Modern configuration');
    }
    const { constants, defaultConfig, imports } = providerConfigBindings(parsed.program);
    const resolve = (expression: Expression | undefined): Expression | undefined => {
      const seen = new Set<string>();
      let current = expression;
      while (current?.type === 'Identifier' && !seen.has(current.name)) {
        seen.add(current.name);
        current = constants.get(current.name);
      }
      return current;
    };
    const argumentOf = (expression: Expression | undefined, binding: string | undefined) => {
      const call = resolve(expression);
      const argument =
        binding !== undefined &&
        call?.type === 'CallExpression' &&
        !call.optional &&
        call.callee.type === 'Identifier' &&
        call.callee.name === binding
          ? call.arguments[0]
          : undefined;
      return argument?.type === 'SpreadElement' ? undefined : resolve(argument);
    };
    const framework = '@modern-js/ultramodern-app-tools';
    const config = argumentOf(
      argumentOf(defaultConfig, imports.get(`${framework}:defineConfig`)),
      imports.get(`${framework}:presetUltramodernWorkspace`),
    );
    const helper = imports.get('../../packages/shared-contracts/tooling/modern-config.ts:createWorkspaceModernConfig');
    const spreads =
      config?.type === 'ObjectExpression'
        ? config.properties.filter((property) => property.type === 'SpreadElement')
        : [];
    const options = spreads.length === 1 ? argumentOf(spreads[0]?.argument, helper) : undefined;
    if (
      options?.type !== 'ObjectExpression' ||
      options.properties.some((property) => property.type === 'SpreadElement')
    ) {
      return yield* invalid('Provider config must compose one canonical workspace policy with explicit Hyperdrives');
    }
    const declarations = options.properties.filter(
      (property) =>
        property.type === 'Property' &&
        !property.computed &&
        property.key.type === 'Identifier' &&
        property.key.name === 'cloudflareHyperdrives',
    );
    const [declaration] = declarations;
    if (
      declarations.length !== 1 ||
      declaration?.type !== 'Property' ||
      declaration.value.type !== 'ArrayExpression' ||
      declaration.value.elements.some((element) => element === null || element.type === 'SpreadElement')
    ) {
      return yield* invalid('Provider workspace policy must declare a literal Hyperdrive list');
    }
    return declaration.value.elements.length > 0;
  });

/** Joins reference-topology providers with their development-overlay ports. */
export const readZeropsProviderTopology = (root: string) =>
  Effect.gen(function* readProviderTopology() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const topology = yield* Schema.decodeUnknownEffect(TopologySchema)(
      yield* fs.readFileString(path.join(root, 'topology/reference-topology.json')),
    );
    const ports = yield* readDevelopmentPorts(root);
    const shellPort = ports[topology.shell.id];
    if (shellPort === undefined) {
      return yield* invalid(`Missing development port for topology Shell: ${topology.shell.id}`);
    }
    const verticals: ProviderVertical[] = [];
    for (const vertical of topology.verticals) {
      const port = ports[vertical.id];
      if (port === undefined) {
        return yield* invalid(`Missing development port for topology provider: ${vertical.id}`);
      }
      const requiresDataPlane = yield* readProviderDataPlaneRequirement(
        yield* fs.readFileString(path.join(root, vertical.path, 'modern.config.ts')),
      );
      verticals.push({ ...vertical, port, requiresDataPlane });
    }
    return { shell: { id: topology.shell.id, port: shellPort }, verticals } satisfies ProviderTopology;
  });

export interface ZeropsToolchain {
  readonly node: string;
  readonly pnpm: string;
}

const renderProvider = (
  vertical: ProviderVertical,
  units: ReadonlyMap<string, ProviderUnit>,
  toolchain: ZeropsToolchain,
) =>
  Effect.gen(function* renderProviderEffect() {
    const { id, package: packageName, path: packageDir } = vertical;
    if (
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id) ||
      packageName !== `@app/${id}` ||
      packageDir !== `verticals/${id}`
    ) {
      return yield* invalid(`Invalid topology provider identity: ${id}`);
    }
    const { port } = vertical;
    if (!isPort(port)) {
      return yield* invalid(`Invalid topology provider port: ${id}`);
    }
    const readiness = `/${id}-api/${id}/readiness`;
    const runtime = `app/.zerops/runtime/${id}`;
    const portKey = `VERTICAL_${id.replaceAll('-', '_').toUpperCase()}_PORT`;
    const environment: (readonly [string, string])[] = [
      ...(vertical.requiresDataPlane ? providerDatabaseEnvironment(id) : []),
      ['NODE_ENV', 'production'],
      ['PORT', `'${port}'`],
      ...(vertical.requiresDataPlane
        ? ([
            ['SPICEDB_CA_CERT', `\${spicedb_SPICEDB_GRPC_TLS_CERT}`],
            ['SPICEDB_ENDPOINT', "'spicedb:50051'"],
            ['SPICEDB_PRESHARED_KEY', `\${spicedb_SPICEDB_GRPC_PRESHARED_KEY}`],
          ] satisfies readonly (readonly [string, string])[])
        : []),
      ['ULTRAMODERN_DEPLOYMENT_ENVIRONMENT', 'stage'],
      ['ULTRAMODERN_ZEROPS_SERVICE', id],
      [portKey, `'${port}'`],
      ...providerApiEnvironment(id, units),
      ...providerIdentityEnvironment(id),
    ];
    const renderedEnvironment = EffectArray.sort(environment, EnvironmentEntryOrder)
      .map(([key, value]) => `        ${key}: ${value}`)
      .join('\n');
    const nodeBin = `$HOME/.local/node-${toolchain.node}/bin`;
    return `  - setup: '${id}'
    build:
      base: 'alpine@3.23'
      envVariables:
        # Zephyr uploads only when the deploy provides ZE_CI_TOKEN; a failed upload must fail the build.
        ZE_FAIL_BUILD: 'true'
      prepareCommands:
        - sudo apk add --no-cache curl libstdc++ libatomic
        - sh /build/source/app/scripts/install-zerops-node.sh ${toolchain.node} ${toolchain.pnpm}
      buildCommands:
        - cd app && PATH="${nodeBin}:$PATH" pnpm install --frozen-lockfile
        - cd app && PATH="${nodeBin}:$PATH" node scripts/verify-zerops-workspace-install.mts
        - cd app && NODE_OPTIONS=--max-old-space-size=4096 ULTRAMODERN_SOURCE_REVISION="$(git rev-parse HEAD)" PATH="${nodeBin}:$PATH" pnpm --filter '${packageName}' run build
        - cd app && PATH="${nodeBin}:$PATH" pnpm run zerops:materialize --app '${id}' --package '${packageName}' --package-dir '${packageDir}'
        - cp 'app/topology/reference-topology.json' '${runtime}/topology.json'
        - cp 'app/topology/local-overlays/development.json' '${runtime}/local-overlay.json'
        - mkdir '${runtime}/node' && cp -a "$HOME/.local/node-${toolchain.node}/bin" "$HOME/.local/node-${toolchain.node}/lib" '${runtime}/node/'
      deployFiles:
        - '${runtime}'
    deploy:
      temporaryShutdown: false
      readinessCheck:
        httpGet:
          port: ${port}
          path: '${readiness}'
        failureTimeout: 3m
        retryPeriod: 10s
    run:
      base: '${providerRuntimeBase}'
      prepareCommands:
        - sudo apk add --no-cache libatomic
      ports:
        - port: ${port}
          protocol: tcp
          httpSupport: true
      envVariables:
${renderedEnvironment}
      healthCheck:
        httpGet:
          port: ${port}
          path: '${readiness}'
      start: sh -c 'cd ${runtime} && PATH="$PWD/node/bin:$PATH" exec npm run serve'`;
  });

export const generateZeropsProviderDeployment = (
  source: string,
  topology: ProviderTopology,
  toolchain: ZeropsToolchain,
) =>
  Effect.gen(function* generateProviderEffect() {
    if (topology.verticals.length === 0) {
      return yield* invalid('Topology has no vertical providers');
    }
    const ids = new Set();
    const ports = new Set();
    for (const vertical of topology.verticals) {
      if (ids.has(vertical.id)) {
        return yield* invalid(`Duplicate topology provider: ${vertical.id}`);
      }
      ids.add(vertical.id);
      const { port } = vertical;
      if (ports.has(port)) {
        return yield* invalid(`Duplicate topology provider port: ${port}`);
      }
      ports.add(port);
    }
    const units = providerUnits(topology);
    const providers = yield* Effect.all(
      topology.verticals.map((vertical) => renderProvider(vertical, units, toolchain)),
    );
    const rendered = `${begin}\n${providers.join('\n\n')}\n${end}`;
    const start = source.indexOf(begin);
    const stop = source.indexOf(end);
    if (start !== -1 || stop !== -1) {
      if (start === -1 || stop < start || source.includes(begin, start + 1) || source.includes(end, stop + 1)) {
        return yield* invalid('Invalid generated provider markers');
      }
      return `${source.slice(0, start)}${rendered}${source.slice(stop + end.length)}`;
    }
    const first = source.indexOf(`  - setup: '${topology.verticals[0]?.id}'\n`);
    const shell = source.indexOf("  - setup: 'shellsuperapp'\n");
    if (first === -1 || shell <= first) {
      return yield* invalid('Missing legacy provider section or Shell boundary');
    }
    return `${source.slice(0, first)}${rendered}\n\n${source.slice(shell)}`;
  });

/** Adds missing topology providers without changing operator-owned infrastructure or workers. */
export const generateZeropsProviderImports = (
  source: string,
  topology: { readonly verticals: readonly ProviderVertical[] },
) =>
  Effect.gen(function* generateProviderImports() {
    const start = source.indexOf(importsBegin);
    const stop = source.indexOf(importsEnd);
    if (
      (start !== -1 || stop !== -1) &&
      (start === -1 ||
        stop < start ||
        source.includes(importsBegin, start + 1) ||
        source.includes(importsEnd, stop + 1))
    ) {
      return yield* invalid('Invalid generated provider import markers');
    }
    const retained = start === -1 ? source : `${source.slice(0, start)}${source.slice(stop + importsEnd.length)}`;
    const importSchema = Schema.Struct({
      services: Schema.Array(
        Schema.Struct({
          enableSubdomainAccess: Schema.optionalKey(Schema.Boolean),
          hostname: Schema.String,
          type: Schema.String,
        }),
      ),
    });
    const imported = yield* Effect.try({
      catch: () => invalid('Invalid Zerops service import YAML'),
      try: () => Schema.decodeUnknownResult(importSchema)(parse(retained)),
    }).pipe(
      Effect.flatMap(Effect.fromResult),
      Effect.mapError(() => invalid('Invalid Zerops service import YAML')),
    );
    const services = new Map(imported.services.map((service) => [service.hostname, service]));
    if (services.size !== imported.services.length) {
      return yield* invalid('Duplicate Zerops service import hostname');
    }
    const hostnames = new Set<string>();
    const missing: string[] = [];
    for (const { id } of topology.verticals) {
      const hostname = id.replaceAll('-', '');
      if (
        !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id) ||
        !/^[a-z0-9]{1,25}$/u.test(hostname) ||
        hostnames.has(hostname)
      ) {
        return yield* invalid(`Invalid or duplicate topology provider hostname: ${id}`);
      }
      hostnames.add(hostname);
      const current = services.get(hostname);
      if (current === undefined) {
        missing.push(`  - hostname: ${hostname}\n    type: ${providerRuntimeBase}\n    enableSubdomainAccess: true`);
      } else if (current.type !== providerRuntimeBase || current.enableSubdomainAccess !== true) {
        return yield* invalid(`Zerops provider import drift: ${id}`);
      }
    }
    if (missing.length === 0 && start === -1) {
      return source;
    }
    const generated = `${importsBegin}\n${missing.join('\n')}\n${importsEnd}`;
    return start === -1
      ? `${source.trimEnd()}\n${generated}\n`
      : `${source.slice(0, start)}${generated}${source.slice(stop + importsEnd.length)}`;
  });

/** Migration discovery now reads the topology/config metadata inventory at runtime, without executing owner config. */
export const generateZeropsProviderMigrations = (source: string, ownerPaths: readonly string[]) =>
  Effect.gen(function* generateProviderMigrations() {
    if (
      new Set(ownerPaths).size !== ownerPaths.length ||
      ownerPaths.some((owner) => !/^verticals\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(owner))
    ) {
      return yield* invalid('Invalid or duplicate topology migration owner');
    }
    if (
      !source.includes('prepareApplicationMigrationPlan') ||
      !source.includes('migrate(stream.directory, stream.configFile)')
    ) {
      return yield* invalid('Migrator must consume the topology-derived migration prerequisite closure');
    }
    return source;
  });

/** Ships topology metadata and every migration owner in the assembled migrator artifact. */
export const generateZeropsMigratorInventory = (source: string, ownerPaths: readonly string[]) =>
  Effect.gen(function* generateMigratorInventory() {
    if (
      new Set(ownerPaths).size !== ownerPaths.length ||
      ownerPaths.some((owner) => !/^verticals\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(owner))
    ) {
      return yield* invalid('Invalid or duplicate topology migration owner');
    }
    const start = source.indexOf("  - setup: 'migrator'\n");
    const stop = source.indexOf('    deploy:\n', start);
    const files = source.indexOf('      deployFiles:\n', start);
    if (start === -1 || files < start || stop < files) {
      return yield* invalid('Missing migrator deployFiles inventory');
    }
    const inventory = new Set(source.slice(files, stop).split('\n'));
    const missing = ['topology', ...ownerPaths].filter((owner) => !inventory.has(`        - 'app/${owner}'`));
    const added = missing.map((owner) => `        - 'app/${owner}'\n`).join('');
    return source.slice(0, stop) + added + source.slice(stop);
  });

const version = /^\d+\.\d+\.\d+$/u;
const PackageManifestSchema = Schema.fromJsonString(Schema.Struct({ packageManager: Schema.String }));

/** Reads the Node pin from `.mise.toml` and the pnpm pin from `package.json#packageManager`. */
export const readZeropsToolchain = (miseToml: string, packageJson: string) =>
  Effect.gen(function* readToolchain() {
    const node = /^node = "(?<node>[^"]+)"$/mu.exec(miseToml)?.groups?.['node'];
    if (node === undefined || !version.test(node)) {
      return yield* invalid('.mise.toml must pin node = "<major>.<minor>.<patch>" under [tools]');
    }
    const { packageManager } = yield* Schema.decodeUnknownEffect(PackageManifestSchema)(packageJson).pipe(
      Effect.mapError(() => invalid('package.json must declare packageManager')),
    );
    const pnpm = /^pnpm@(?<pnpm>[^+]+)/u.exec(packageManager)?.groups?.['pnpm'];
    if (pnpm === undefined || !version.test(pnpm)) {
      return yield* invalid('package.json#packageManager must pin pnpm@<major>.<minor>.<patch>');
    }
    return { node, pnpm };
  });

const runtime = ManagedRuntime.make(NodeServices.layer);
const runCommand = ({ write }: { readonly write: boolean }) =>
  Effect.gen(function* runProviderGenerator() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve();
    const sourcePath = path.join(root, 'zerops.yaml');
    const source = yield* fs.readFileString(sourcePath);
    const topology = yield* readZeropsProviderTopology(root);
    const toolchain = yield* readZeropsToolchain(
      yield* fs.readFileString(path.join(root, '.mise.toml')),
      yield* fs.readFileString(path.join(root, 'package.json')),
    );
    const generatedProviders = yield* generateZeropsProviderDeployment(source, topology, toolchain);
    const importPath = path.join(root, 'zerops-import.yaml');
    const importSource = yield* fs.readFileString(importPath);
    const generatedImports = yield* generateZeropsProviderImports(importSource, topology);
    const migratorPath = path.join(root, 'scripts/run-zerops-migrator.mjs');
    const migratorSource = yield* fs.readFileString(migratorPath);
    const migrationOwners = yield* Effect.all(
      topology.verticals.map((vertical) =>
        fs
          .exists(path.join(root, vertical.path, 'drizzle.config.ts'))
          .pipe(Effect.map((exists) => (exists ? [vertical.path] : []))),
      ),
      { concurrency: 4 },
    );
    const generated = yield* generateZeropsMigratorInventory(generatedProviders, migrationOwners.flat());
    const generatedMigrations = yield* generateZeropsProviderMigrations(migratorSource, migrationOwners.flat());
    if (write) {
      yield* fs.writeFileString(sourcePath, generated);
      yield* fs.writeFileString(importPath, generatedImports);
      yield* fs.writeFileString(migratorPath, generatedMigrations);
    } else if (generated !== source || generatedImports !== importSource || generatedMigrations !== migratorSource) {
      yield* invalid('Zerops provider deployment drift: run pnpm zerops:providers --write');
    }
  });
const command = Command.make(
  'generate-zerops-provider-deployment',
  { write: Flag.Boolean('write').pipe(Flag.withDefault(false)) },
  runCommand,
);
if (import.meta.main) {
  void runtime.runPromise(Command.run(command, { version: '1.0.0' }));
}
