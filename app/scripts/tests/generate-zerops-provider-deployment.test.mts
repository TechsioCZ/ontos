import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  generateZeropsProviderDeployment,
  generateZeropsProviderImports,
  generateZeropsProviderMigrations,
  generateZeropsMigratorInventory,
  readProviderDataPlaneRequirement,
  readZeropsProviderTopology,
  readZeropsToolchain,
} from '../generate-zerops-provider-deployment.mts';

const root = path.resolve(import.meta.dirname, '../..');
const PARTY_REGISTRY = 'party-registry';
const invalidMigrationOwner = 'Invalid or duplicate topology migration owner';
const toolchain = { node: '26.7.0', pnpm: '12.4.2' };
const ledgerSource = "zerops:\n  - setup: 'ledger'\n\n  - setup: 'shellsuperapp'\n";
const ledgerPath = 'verticals/ledger';
const projectsPath = 'verticals/projects';
const ledger = {
  id: 'ledger',
  package: '@app/ledger',
  path: ledgerPath,
  port: 4140,
  requiresDataPlane: true,
};

const modernConfigWith = (bindings: string) => `
import { defineConfig, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';
import { createWorkspaceModernConfig as workspacePolicy } from '../../packages/shared-contracts/tooling/modern-config.ts';
const config = presetUltramodernWorkspace({
  ...workspacePolicy({ cloudflareHyperdrives: ${bindings} }),
}, {});
export default defineConfig(config);
`;

it.effect('reads data-plane requirements from the canonical policy composed into the exported config', () =>
  Effect.gen(function* declaredRequirements() {
    expect(yield* readProviderDataPlaneRequirement(modernConfigWith('[]'))).toBe(false);
    expect(
      yield* readProviderDataPlaneRequirement(modernConfigWith('[SHARED_RUNTIME_IDENTITY.cloudflareHyperdrive]')),
    ).toBe(true);
    for (const source of [
      '// cloudflareHyperdrives: []',
      modernConfigWith('bindings'),
      modernConfigWith('[...bindings]'),
      modernConfigWith('[]').replace('...workspacePolicy({ cloudflareHyperdrives: [] })', ''),
      modernConfigWith('[]').replace('export default defineConfig(config);', 'export default defineConfig({});'),
      modernConfigWith('[]').replace('cloudflareHyperdrives: []', 'cloudflareHyperdrives: [], ...override'),
      modernConfigWith('[]').replace(
        'cloudflareHyperdrives: []',
        'cloudflareHyperdrives: [], cloudflareHyperdrives: []',
      ),
    ]) {
      expect((yield* Effect.flip(readProviderDataPlaneRequirement(source))).reason).toMatch(
        /Invalid provider Modern configuration|Provider (?:config|workspace policy) must/u,
      );
    }
  }),
);

it.effect('generates a stateless provider without database or SpiceDB credentials and retains its health policy', () =>
  Effect.gen(function* statelessProvider() {
    const generated = yield* generateZeropsProviderDeployment(
      ledgerSource,
      { verticals: [{ ...ledger, requiresDataPlane: false }] },
      toolchain,
    );
    expect(generated).not.toContain('DATABASE_URL');
    expect(generated).not.toContain('SPICEDB_');
    expect(generated).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY');
    expect(generated).toContain("path: '/ledger-api/ledger/readiness'");
    expect(generated).toContain("PORT: '4140'");
    expect(generated).toContain('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: stage');
    expect(generated).toContain("pnpm --filter '@app/ledger' run build");
    expect(
      yield* generateZeropsProviderDeployment(
        generated,
        { verticals: [{ ...ledger, requiresDataPlane: false }] },
        toolchain,
      ),
    ).toBe(generated);
  }),
);

it.effect('reproduces the checked-in provider setups from topology and preserves other services', () =>
  Effect.gen(function* testProviderReproducer() {
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(path.join(root, 'zerops.yaml'));
    const topology = yield* readZeropsProviderTopology(root);
    const checkedInToolchain = yield* readZeropsToolchain(
      yield* fs.readFileString(path.join(root, '.mise.toml')),
      yield* fs.readFileString(path.join(root, 'package.json')),
    );
    expect(yield* generateZeropsProviderDeployment(source, topology, checkedInToolchain)).toBe(source);
    const imports = yield* fs.readFileString(path.join(root, 'zerops-import.yaml'));
    expect(yield* generateZeropsProviderImports(imports, topology)).toBe(imports);
    for (const vertical of topology.verticals) {
      expect(source).toContain(`  - setup: '${vertical.id}'\n`);
      expect(source).toContain(
        `--app '${vertical.id}' --package '${vertical.package}' --package-dir '${vertical.path}'`,
      );
    }
    expect(source).toContain("  - setup: 'migrator'\n");
    expect(source).toContain("  - setup: 'shellsuperapp'\n");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('generates missing public provider imports and preserves private services idempotently', () =>
  Effect.gen(function* importsAreComplete() {
    const source =
      'services:\n  - hostname: db18\n    type: postgresql:single@18\n  - hostname: ledgerworker\n    type: nodejs@24\n';
    const generated = yield* generateZeropsProviderImports(source, { verticals: [ledger] });
    expect(generated).toContain(source);
    expect(generated).toContain('  - hostname: ledger\n    type: nodejs@24\n    enableSubdomainAccess: true');
    expect(yield* generateZeropsProviderImports(generated, { verticals: [ledger] })).toBe(generated);
    for (const invalidSource of [
      'services:\n  - hostname: ledger\n    type: nodejs@24\n',
      'services:\n  - hostname: db18\n    type: postgresql:single@18\n  - hostname: db18\n    type: postgresql:single@18\n',
    ]) {
      expect(
        (yield* Effect.flip(generateZeropsProviderImports(invalidSource, { verticals: [ledger] }))).reason,
      ).toMatch(/Zerops provider import drift|Duplicate Zerops service import hostname/u);
    }
  }),
);

it.effect('rejects duplicate provider identity and port instead of emitting ambiguous YAML', () =>
  Effect.gen(function* invalidDuplicates() {
    const vertical = ledger;
    const source = ledgerSource;
    expect(
      (yield* Effect.flip(generateZeropsProviderDeployment(source, { verticals: [vertical, vertical] }, toolchain)))
        .reason,
    ).toBe('Duplicate topology provider: ledger');
    expect(
      (yield* Effect.flip(
        generateZeropsProviderDeployment(
          source,
          {
            verticals: [vertical, { ...vertical, id: 'invoice', package: '@app/invoice', path: 'verticals/invoice' }],
          },
          toolchain,
        ),
      )).reason,
    ).toBe('Duplicate topology provider port: 4140');
  }),
);

it.effect('rejects malformed identity, source boundaries, and provider drift', () =>
  Effect.gen(function* invalidProvider() {
    const vertical = ledger;
    const source = ledgerSource;
    expect(
      (yield* Effect.flip(
        generateZeropsProviderDeployment(source, { verticals: [{ ...vertical, path: 'verticals/other' }] }, toolchain),
      )).reason,
    ).toBe('Invalid topology provider identity: ledger');
    expect(
      (yield* Effect.flip(generateZeropsProviderDeployment('zerops:\n', { verticals: [vertical] }, toolchain))).reason,
    ).toBe('Missing legacy provider section or Shell boundary');
    const generated = yield* generateZeropsProviderDeployment(source, { verticals: [vertical] }, toolchain);
    expect(yield* generateZeropsProviderDeployment(generated, { verticals: [vertical] }, toolchain)).toBe(generated);
    expect(
      yield* generateZeropsProviderDeployment(
        generated.replace("PORT: '4140'", "PORT: '4141'"),
        {
          verticals: [vertical],
        },
        toolchain,
      ),
    ).toBe(generated);
  }),
);

it.effect('keeps provider startup independent of composition availability', () =>
  Effect.gen(function* independentCompositionStartup() {
    const customerContext = {
      id: 'commerce-customer-context',
      package: '@app/commerce-customer-context',
      path: 'verticals/commerce-customer-context',
      port: 4101,
      requiresDataPlane: true,
    };
    const partyRegistry = {
      id: PARTY_REGISTRY,
      package: '@app/party-registry',
      path: 'verticals/party-registry',
      port: 4102,
      requiresDataPlane: true,
    };
    const source = "zerops:\n  - setup: 'commerce-customer-context'\n\n  - setup: 'shellsuperapp'\n";
    const generated = yield* generateZeropsProviderDeployment(
      source,
      {
        verticals: [customerContext, partyRegistry],
      },
      toolchain,
    );
    const customerContextStart = generated.indexOf("  - setup: 'commerce-customer-context'");
    const partyRegistryStart = generated.indexOf("  - setup: 'party-registry'");
    const customerContextBlock = generated.slice(customerContextStart, partyRegistryStart);
    const partyRegistryBlock = generated.slice(
      partyRegistryStart,
      generated.indexOf('  # </generated', partyRegistryStart),
    );

    expect(customerContextBlock).toContain("start: sh -c 'cd app/.zerops/runtime/commerce-customer-context");
    expect(partyRegistryBlock).toContain("start: sh -c 'cd app/.zerops/runtime/party-registry");
    expect(generated).not.toContain('ONTOS_ACTIVE_APPLICATION_COMPOSITION_SNAPSHOT_JSON');
    expect(generated).not.toContain('test -n');
  }),
);

it.effect('pins the build toolchain from .mise.toml and packageManager and ships Node with the runtime', () =>
  Effect.gen(function* toolchainPins() {
    const vertical = ledger;
    const pinned = yield* readZeropsToolchain(
      '[tools]\nnode = "27.1.0"\n',
      JSON.stringify({ packageManager: 'pnpm@12.5.0+sha512.abc' }),
    );
    expect(pinned).toEqual({ node: '27.1.0', pnpm: '12.5.0' });
    const generated = yield* generateZeropsProviderDeployment(ledgerSource, { verticals: [vertical] }, pinned);
    expect(generated).toContain('install-zerops-node.sh 27.1.0 12.5.0');
    expect(generated).toContain(
      `cp -a "$HOME/.local/node-27.1.0/bin" "$HOME/.local/node-27.1.0/lib" 'app/.zerops/runtime/ledger/node/'`,
    );
    expect(generated).toContain('PATH="$PWD/node/bin:$PATH" exec npm run serve');
    expect(generated).not.toContain('initCommands');
    expect(generated).not.toMatch(/virtual-store|VIRTUAL_STORE|--force/u);
    expect(
      (yield* Effect.flip(readZeropsToolchain('[tools]\nnode = "lts"\n', '{"packageManager":"pnpm@12.5.0"}'))).reason,
    ).toBe('.mise.toml must pin node = "<major>.<minor>.<patch>" under [tools]');
    expect(
      (yield* Effect.flip(readZeropsToolchain('node = "27.1.0"\n', '{"packageManager":"npm@11.0.0"}'))).reason,
    ).toBe('package.json#packageManager must pin pnpm@<major>.<minor>.<patch>');
  }),
);

const migratorFixture =
  'const before = yield* prepareApplicationMigrationPlan(requirements);\nfor (const stream of before.streams) { yield* migrate(stream.directory, stream.configFile); }\n';
it.effect('uses topology discovery without adding unconditional owner initialization', () =>
  Effect.gen(function* migrationOwnerGeneration() {
    const owners = [ledgerPath, projectsPath];
    expect(yield* generateZeropsProviderMigrations(migratorFixture, owners)).toBe(migratorFixture);
    expect(yield* generateZeropsProviderMigrations(migratorFixture, owners)).not.toContain(
      "migrate('verticals/projects'",
    );
  }),
);
it.effect('preserves closure execution and rejects invalid or duplicate topology owners', () =>
  Effect.gen(function* invalidMigrationOwners() {
    expect(yield* generateZeropsProviderMigrations(migratorFixture, [ledgerPath])).toBe(migratorFixture);
    const invalidOwner = yield* generateZeropsProviderMigrations(migratorFixture, ['../escape']).pipe(Effect.flip);
    expect(invalidOwner.reason).toBe(invalidMigrationOwner);
    const duplicateOwner = yield* generateZeropsProviderMigrations(migratorFixture, [projectsPath, projectsPath]).pipe(
      Effect.flip,
    );
    expect(duplicateOwner.reason).toBe(invalidMigrationOwner);
    expect(
      (yield* generateZeropsProviderMigrations('unconditional migrations', [ledgerPath]).pipe(Effect.flip)).reason,
    ).toBe('Migrator must consume the topology-derived migration prerequisite closure');
  }),
);

it.effect('ships missing migration owners without changing other deployment files', () =>
  Effect.gen(function* migratorArtifactCoverage() {
    const source =
      "zerops:\n  - setup: 'migrator'\n    build:\n      deployFiles:\n        - 'app/packages'\n        - 'app/verticals/ledger'\n    deploy:\n      temporaryShutdown: false\n";
    const generated = yield* generateZeropsMigratorInventory(source, [ledgerPath, projectsPath]);
    expect(generated).toContain(
      "        - 'app/packages'\n        - 'app/verticals/ledger'\n        - 'app/topology'\n        - 'app/verticals/projects'\n    deploy:",
    );
    expect(yield* generateZeropsMigratorInventory(generated, [ledgerPath, projectsPath])).toBe(generated);
    expect(generated.match(/- 'app\/topology'/gu)).toHaveLength(1);
    expect((yield* Effect.flip(generateZeropsMigratorInventory(source, ['../outside']))).reason).toBe(
      invalidMigrationOwner,
    );
    expect((yield* Effect.flip(generateZeropsMigratorInventory('zerops:\n', [projectsPath]))).reason).toBe(
      'Missing migrator deployFiles inventory',
    );
  }),
);

const CART = 'commerce-cart';
const SHELL = { id: 'shell-super-app', port: 3020 };
const provider = (id: string, port: number) => ({
  id,
  package: `@app/${id}`,
  path: `verticals/${id}`,
  port,
  requiresDataPlane: true,
});

const databaseUrls = (section: string) => section.match(/^ {8}[A-Z_]*DATABASE_URL: .*$/gmu) ?? [];

it.effect('gives the internal API bases only to the deployments that hold the module credential', () =>
  Effect.gen(function* apiBasesFollowCredentialHolders() {
    const generated = yield* generateZeropsProviderDeployment(
      "zerops:\n  - setup: 'commerce-customer-context'\n\n  - setup: 'shellsuperapp'\n",
      { shell: SHELL, verticals: [provider('commerce-customer-context', 4101), provider(PARTY_REGISTRY, 4102)] },
      toolchain,
    );
    const customerContextStart = generated.indexOf("  - setup: 'commerce-customer-context'");
    const partyRegistryStart = generated.indexOf(`  - setup: '${PARTY_REGISTRY}'`);
    const customerContextBlock = generated.slice(customerContextStart, partyRegistryStart);
    const partyRegistryBlock = generated.slice(
      partyRegistryStart,
      generated.indexOf('  # </generated', partyRegistryStart),
    );

    // Party Registry is worker-only: its request service neither calls other modules nor holds the credential.
    expect(partyRegistryBlock).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY');
    expect(partyRegistryBlock).not.toContain('ONTOS_PARTY_REGISTRY_API_BASE_URL');
    expect(partyRegistryBlock).not.toContain('ONTOS_PRIVACY_API_BASE_URL');
    expect(partyRegistryBlock).not.toContain('ONTOS_SHELL_GATEWAY_BASE_URL');
    // A service-and-worker unit's request service holds its credential and calls its APIs.
    expect(customerContextBlock).toContain(
      `ONTOS_GATEWAY_MODULE_API_KEY: \${migrator_ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CUSTOMER_CONTEXT}`,
    );
    expect(customerContextBlock).toContain(
      "ONTOS_SHELL_GATEWAY_BASE_URL: 'http://shellsuperapp:3020/shell-super-app-api'",
    );
  }),
);

it.effect('binds Party Registry to its dedicated request identity and every other provider to the shared role', () =>
  Effect.gen(function* providerDatabaseIdentities() {
    const party = {
      id: PARTY_REGISTRY,
      package: '@app/party-registry',
      path: 'verticals/party-registry',
      port: 4102,
      requiresDataPlane: true,
    };
    const generated = yield* generateZeropsProviderDeployment(
      "zerops:\n  - setup: 'party-registry'\n\n  - setup: 'shellsuperapp'\n",
      { verticals: [party, ledger] },
      toolchain,
    );
    const [partySection = '', ledgerSection = ''] = generated
      .split(/(?=^ {2}- setup: )/mu)
      .filter(
        (section) => section.startsWith("  - setup: 'party-registry'") || section.startsWith("  - setup: 'ledger'"),
      );
    expect(databaseUrls(partySection)).toStrictEqual([
      `        PARTY_REGISTRY_DATABASE_URL: postgresql://party_registry_runtime:\${migrator_PARTY_REGISTRY_DB_PASSWORD}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`,
    ]);
    expect(databaseUrls(ledgerSection)).toStrictEqual([
      `        DATABASE_URL: postgresql://ontos_runtime:\${db18_password}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`,
    ]);
    // Zerops environment keys stay sorted, so the dedicated URL sits directly before PORT.
    expect(partySection).toMatch(/ {8}PARTY_REGISTRY_DATABASE_URL: [^\n]+\n {8}PORT: '4102'/u);
  }),
);

it.effect('binds Commerce Order to the internal API base of each owner it calls and to its module credential', () =>
  Effect.gen(function* commerceOrderEnvironment() {
    const generated = yield* generateZeropsProviderDeployment(
      "zerops:\n  - setup: 'commerce-order'\n\n  - setup: 'shellsuperapp'\n",
      {
        shell: SHELL,
        verticals: [provider('commerce-order', 4116), provider(CART, 4115), ledger],
      },
      toolchain,
    );
    const sections = generated.split(/(?=^ {2}- setup: )/mu);
    const order = sections.find((section) => section.startsWith("  - setup: 'commerce-order'")) ?? '';
    const ledgerSection = sections.find((section) => section.startsWith("  - setup: 'ledger'")) ?? '';

    expect(order).toContain("        ONTOS_COMMERCE_CART_API_BASE_URL: 'http://commercecart:4115/commerce-cart-api'\n");
    expect(order).toContain("        ONTOS_ORDER_API_BASE_URL: 'http://commerceorder:4116/commerce-order-api'\n");
    expect(order).toContain("        ONTOS_SHELL_GATEWAY_BASE_URL: 'http://shellsuperapp:3020/shell-super-app-api'\n");
    expect(order).toContain(
      `        ONTOS_GATEWAY_MODULE_API_KEY: \${migrator_ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_ORDER}\n`,
    );
    expect(order).not.toMatch(/_GATEWAY_API_KEY|_PRINCIPAL_ID|_NAMESPACE_ID|_SERVICE_GRANTS/u);
    // An owner the topology does not deploy gets no base, rather than an address nothing serves.
    expect(order).not.toContain('ONTOS_TAX_API_BASE_URL');
    expect(ledgerSection).not.toContain('ONTOS_ORDER_');
    expect(ledgerSection).not.toContain('_API_BASE_URL');
    expect(ledgerSection).not.toContain('ONTOS_SHELL_GATEWAY_BASE_URL');
  }),
);

it.effect('binds each Order-flow owner to its own credentials, per-environment values and owner API bases', () =>
  Effect.gen(function* orderFlowOwnerEnvironment() {
    const generated = yield* generateZeropsProviderDeployment(
      "zerops:\n  - setup: 'pricing'\n\n  - setup: 'shellsuperapp'\n",
      {
        shell: SHELL,
        verticals: [provider('pricing', 4106), provider(CART, 4115), provider('catalog', 4105)],
      },
      toolchain,
    );
    const sections = generated.split(/(?=^ {2}- setup: )/mu);
    const section = (setup: string) =>
      sections.find((candidate) => candidate.startsWith(`  - setup: '${setup}'`)) ?? '';

    expect(section('pricing')).toContain(
      `        ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET: \${migrator_ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET}\n`,
    );
    expect(section('pricing')).toContain(
      `        ONTOS_GATEWAY_MODULE_API_KEY: \${migrator_ONTOS_GATEWAY_MODULE_API_KEY_PRICING}\n`,
    );
    expect(section(CART)).toContain("        ONTOS_CATALOG_API_BASE_URL: 'http://catalog:4105/catalog-api'\n");
    expect(section(CART)).toContain(
      `        ONTOS_GATEWAY_MODULE_API_KEY: \${migrator_ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CART}\n`,
    );
    // Neither owner carries another owner's module credential, and Catalog reads none of them.
    expect(section('pricing')).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CART');
    expect(section(CART)).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY_PRICING');
    // Catalog holds only its own module credential; it calls Shell, reads no owner base.
    expect(section('catalog')).toContain(
      `        ONTOS_GATEWAY_MODULE_API_KEY: \${migrator_ONTOS_GATEWAY_MODULE_API_KEY_CATALOG}\n`,
    );
    expect(section('catalog')).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY_PRICING');
  }),
);

it.effect(
  'keeps the Party Registry module credential and API bases off its request service, which only its Outbox Worker needs',
  () =>
    Effect.gen(function* partyRegistryCredentialScope() {
      const generated = yield* generateZeropsProviderDeployment(
        `zerops:\n  - setup: '${PARTY_REGISTRY}'\n\n  - setup: 'shellsuperapp'\n`,
        { shell: SHELL, verticals: [provider(PARTY_REGISTRY, 4102)] },
        toolchain,
      );
      const section =
        generated
          .split(/(?=^ {2}- setup: )/mu)
          .find((candidate) => candidate.startsWith(`  - setup: '${PARTY_REGISTRY}'`)) ?? '';

      expect(section).not.toContain('ONTOS_GATEWAY_MODULE_API_KEY');
      expect(section).not.toContain('ONTOS_SHELL_GATEWAY_BASE_URL');
    }),
);
