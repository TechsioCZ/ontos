import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Array as EffectArray, Effect, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import { loadApplicationMigrationInventory } from '../application-migration-inventory.mts';
import {
  DEPLOYMENT_ENVIRONMENT_VARIABLE,
  materializeZeropsEnvironment,
  SPICEDB_ENDPOINT_VARIABLE,
} from '../materialize-zerops-environment.mts';
import { generateOutboxWorkerDeployment } from '../generate-outbox-worker-deployment.mjs';
import { OUTBOX_WORKER_HOST } from '../outbox-worker-delivery.mjs';
import {
  declaresModuleCalls,
  gatewayModuleBindingsProblem,
  OWNER_RUNTIME_CONFIGURATIONS,
  SHELL_CREDENTIAL_VARIABLES,
  UNIT_RUNTIME_VALUES,
  WORKER_OPERATOR_VALUES,
  requestServiceHoldsModuleCredential,
  SHELL_GATEWAY_BASE_URL_VARIABLE,
} from '../ops/owner-runtime-configuration.mts';

const { deriveOntosModuleDeploymentContract } = await import(
  /* webpackIgnore: true */
  '../generate-ontos-module-contract.mts'
);

const runtimeDatabaseUrl = `DATABASE_URL: postgresql://ontos_runtime:\${db18_password}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`;
const commerceCustomerContextSetup = 'commerce-customer-context';
const priceGroupCatalogSetup = 'price-group-catalog';
const PARTY_REGISTRY_WORKER_SETUP = 'party-registry-worker';
const zeropsYamlPath = new URL('../../zerops.yaml', import.meta.url);
const hostEntryPath = new URL('../outbox-worker-host.generated.mts', import.meta.url);

const ZeropsYamlSchema = Schema.Struct({
  zerops: Schema.Array(Schema.Struct({ run: Schema.Struct({ base: Schema.String }), setup: Schema.String })),
});
const ZeropsImportSchema = Schema.Struct({
  services: Schema.Array(
    Schema.Struct({
      enableSubdomainAccess: Schema.optional(Schema.Boolean),
      hostname: Schema.String,
      type: Schema.String,
    }),
  ),
});

const zeropsImportPath = new URL('../../zerops-import.yaml', import.meta.url);
const ServiceEnvironmentSchema = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      run: Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
      setup: Schema.String,
    }),
  ),
});
const DATABASE_URL_KEYS = [
  'ASSORTMENT_DATABASE_URL',
  'ASSORTMENT_WORKER_DATABASE_URL',
  'DATABASE_URL',
  'PARTY_REGISTRY_DATABASE_URL',
  'PARTY_REGISTRY_WORKER_DATABASE_URL',
  'SHELL_GATEWAY_ISSUER_DATABASE_URL',
];
const identityUrl = (role: string, password: string) =>
  `postgresql://${role}:\${${password}}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`;

const serviceEnvironments = (): ReadonlyMap<string, Readonly<Record<string, string>>> =>
  new Map(
    Schema.decodeUnknownSync(ServiceEnvironmentSchema)(parse(readFileSync(zeropsYamlPath, 'utf-8'))).zerops.map(
      ({ run, setup }) => [setup, run.envVariables ?? {}],
    ),
  );

const databaseUrlKeys = (environment: Readonly<Record<string, string>>) =>
  DATABASE_URL_KEYS.filter((key) => environment[key] !== undefined);

const serviceBlock = (zeropsYaml: string, setup: string): string => {
  const start = zeropsYaml.indexOf(`  - setup: '${setup}'`);
  const end = zeropsYaml.indexOf('\n  - setup:', start + 1);

  expect(start).toBeGreaterThanOrEqual(0);
  return zeropsYaml.slice(start, end === -1 ? undefined : end);
};

it('places the relay deployment references only on their declared holders (#2379)', () => {
  const environments = serviceEnvironments();
  for (const [variable, setups] of [
    [
      'COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID',
      [commerceCustomerContextSetup, `${commerceCustomerContextSetup}-worker`, OUTBOX_WORKER_HOST.stageSetup],
    ],
    ['ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED', ['communications']],
    ['ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS', ['privacy']],
  ] as const) {
    const references = [...environments].flatMap(([setup, environment]) =>
      Object.entries(environment)
        .filter(([key, value]) => key === variable || value.includes(variable))
        .map(([key, value]) => [setup, key, value]),
    );
    expect(references).toEqual(setups.map((setup) => [setup, variable, `\${migrator_${variable}}`]));
  }
});

it('binds generated PostgreSQL credentials into every database-using service', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');

  for (const setup of [
    'migrator',
    commerceCustomerContextSetup,
    'payment-term-catalog',
    priceGroupCatalogSetup,
    'commerce-market-catalog',
    'catalog',
    'pricing',
    'storefront-registry',
    'shellsuperapp',
  ]) {
    expect(serviceBlock(zeropsYaml, setup)).toContain(runtimeDatabaseUrl);
  }
});

it('binds the SpiceDB datastore password, never a URL, into the migrator and SpiceDB services', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const migrator = serviceBlock(zeropsYaml, 'migrator');
  const spicedb = serviceBlock(zeropsYaml, 'spicedb');

  expect(migrator).toContain(`SPICEDB_DATABASE_PASSWORD: \${spicedb_SPICEDB_DATABASE_PASSWORD}`);
  expect(spicedb).toContain(`SPICEDB_DATABASE_HOST: \${db18_hostname}`);
  expect(spicedb).toContain(`SPICEDB_DATABASE_PORT: \${db18_port}`);
  expect(spicedb).toContain(`- 'app/scripts/spicedb-datastore-uri.sh'`);
  expect(zeropsYaml).not.toContain('SPICEDB_DATASTORE_CONN_URI');
  expect(zeropsYaml).not.toContain('SPICEDB_DATABASE_URL');
});

it('inherits a stable composition source without coupling service startup to publication', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const customerContext = serviceBlock(zeropsYaml, commerceCustomerContextSetup);

  expect(zeropsYaml).toContain('ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL');
  expect(zeropsYaml).toContain('ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN');
  expect(customerContext).toContain("start: sh -c 'cd app/.zerops/runtime/commerce-customer-context");
  expect(zeropsYaml).not.toContain('ONTOS_ACTIVE_APPLICATION_COMPOSITION_SNAPSHOT_JSON');
  expect(customerContext).not.toContain('test -n');
});

it('binds Commerce to the independently deployed Price Group Catalog API base', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const commerce = serviceBlock(zeropsYaml, commerceCustomerContextSetup);
  const priceGroupCatalog = serviceBlock(zeropsYaml, priceGroupCatalogSetup);

  expect(commerce).toContain(
    `ONTOS_PRICE_GROUP_CATALOG_BASE_URL: 'http://pricegroupcatalog:4108/price-group-catalog-api'`,
  );
  expect(priceGroupCatalog).toContain(`VERTICAL_PRICE_GROUP_CATALOG_PORT: '4108'`);
  expect(priceGroupCatalog).toContain(`path: '/price-group-catalog-api/price-group-catalog/readiness'`);
});

const ORDER_MODULE_SETUPS = ['commerce-order', 'commerce-order-worker'] as const;
const ORDER_RUNTIME_SETUPS = [...ORDER_MODULE_SETUPS, OUTBOX_WORKER_HOST.stageSetup];
it('binds Commerce Order, its worker and the host to every internal owner API base Order calls', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');

  for (const setup of ORDER_RUNTIME_SETUPS) {
    const block = serviceBlock(zeropsYaml, setup);
    for (const binding of [
      "ONTOS_COMMERCE_CART_API_BASE_URL: 'http://commercecart:4115/commerce-cart-api'",
      "ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: 'http://commercecustomercontext:4101/commerce-customer-context-api'",
      "ONTOS_ORDER_API_BASE_URL: 'http://commerceorder:4116/commerce-order-api'",
      "ONTOS_PAYMENT_TERM_CATALOG_API_BASE_URL: 'http://paymenttermcatalog:4103/payment-term-catalog-api'",
      "ONTOS_PRICING_API_BASE_URL: 'http://pricing:4106/pricing-api'",
      "ONTOS_SHELL_GATEWAY_BASE_URL: 'http://shellsuperapp:3020/shell-super-app-api'",
      "ONTOS_TAX_API_BASE_URL: 'http://tax:4112/tax-api'",
    ]) {
      expect(block).toContain(`        ${binding}\n`);
    }
  }
});

it('gives the Order runtimes the Order module credential and no other owner credential', () => {
  const environments = serviceEnvironments();

  for (const setup of ORDER_MODULE_SETUPS) {
    expect(environments.get(setup)?.['ONTOS_GATEWAY_MODULE_API_KEY']).toBe(
      `\${migrator_ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_ORDER}`,
    );
  }
  // The Outbox Worker host receives each hosted owner's credential under its own per-unit name instead.
  expect(environments.get(OUTBOX_WORKER_HOST.stageSetup)?.['ONTOS_GATEWAY_MODULE_API_KEY']).toBeUndefined();
});

/** An owner's own service and, when it has an Outbox Worker, that worker. The shared host carries no module credential. */
const ownerRuntimeSetups = (unitId: string, setups: ReadonlySet<string>) =>
  setups.has(`${unitId}-worker`) ? [unitId, `${unitId}-worker`] : [unitId];

/** The stage host runs the Outbox Workers of every unit its generated entry imports, so it reads their secrets too. */
const secretHolderSetups = (unitId: string, setups: ReadonlySet<string>) =>
  readFileSync(hostEntryPath, 'utf-8').includes(`'@app/${unitId}/outbox-worker-host'`)
    ? [...ownerRuntimeSetups(unitId, setups), OUTBOX_WORKER_HOST.stageSetup]
    : ownerRuntimeSetups(unitId, setups);

// Locki exposes the host index through a restricted Git executable without -z support.
const trackedFiles = (cwd: string): readonly string[] => {
  const options = { cwd, encoding: 'utf-8' } as const;
  if (!existsSync('/opt/locki/bin/high/git')) {
    return execFileSync('/usr/bin/git', ['ls-files', '-z', '--', '.'], options).split('\0');
  }
  const names = execFileSync('/opt/locki/bin/high/git', ['ls-files', '--', '.'], options).split('\n');
  if (names.some((file) => file.startsWith('"'))) {
    throw new Error('Cannot inspect quoted source paths through Locki');
  }
  return names;
};

/** Committed production sources, never another test's transient generated runtime. */
const verticalSourceFiles = (directory: string): readonly string[] =>
  trackedFiles(directory)
    .filter((file) => /\.m?ts$/u.test(file) && !file.split('/').includes('tests') && !/\.test\./u.test(file))
    .map((file) => path.join(directory, file));

/** The vertical units whose production code still calls another module through the delegated gateway client. */
const gatewayClientCallerUnits = (): readonly string[] => {
  const verticals = fileURLToPath(new URL('../../verticals/', import.meta.url));
  const callers = new Set(
    verticalSourceFiles(verticals)
      .filter((file) => {
        const source = readFileSync(file, 'utf-8');
        // A channel edge presents the storefront access token, which is no redeemed scope, to the delegated issuer.
        return (
          (source.includes("'@app/shared-contracts/gateway-context-server'") &&
            source.includes('acquireDelegatedGatewayContext')) ||
          (source.includes("'@app/shared-contracts/server/gateway-context-api-key'") &&
            source.includes('issueDelegatedGatewayContext'))
        );
      })
      .map((file) => path.relative(verticals, file).split(path.sep)[0] ?? ''),
  );
  return EffectArray.sort([...callers], Order.String);
};

const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
const TopologySchema = Schema.fromJsonString(
  Schema.Struct({ verticals: Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })) }),
);

/** The vertical units whose built module contract declares a call to another module (`declaresModuleCalls`). */
const declaredCallerUnits = Effect.fn('DeploymentContract.declaredCallerUnits')(function* declaredCallerUnits() {
  const topology = Schema.decodeUnknownSync(TopologySchema)(
    readFileSync(path.join(workspaceRoot, 'topology/reference-topology.json'), 'utf-8'),
  );
  const contracts = yield* Effect.forEach(
    topology.verticals,
    ({ path: verticalPath }) =>
      deriveOntosModuleDeploymentContract({ vertical: path.basename(verticalPath), workspaceRoot }),
    { concurrency: 2 },
  );
  return EffectArray.sort(
    contracts.filter(({ manifest }) => declaresModuleCalls(manifest)).map(({ deployment }) => deployment.appId),
    Order.String,
  );
});

it('counts a module as a caller by its declared requirement callers or registered-workload calls', () => {
  const requirement = {};
  expect(declaresModuleCalls({})).toBe(false);
  expect(declaresModuleCalls({ requirements: { operations: [requirement] } })).toBe(false);
  expect(declaresModuleCalls({ requirements: { operations: [{ ...requirement, callers: [] }] } })).toBe(false);
  expect(
    declaresModuleCalls({ requirements: { operations: [{ ...requirement, callers: [{ kind: 'person' }] }] } }),
  ).toBe(true);
  expect(declaresModuleCalls({ registeredWorkloadCalls: [{ workloadKey: 'commerce.catalog.read' }] })).toBe(true);
});

it.live(
  'gives every module that calls another module its own module credential, and no other module one',
  () =>
    Effect.gen(function* everyCallerHoldsItsCredential() {
      const declared = yield* declaredCallerUnits();
      // The SDK callers carry no gateway client import; their manifests alone show the call.
      expect(declared).toEqual(expect.arrayContaining(['commerce-customer-context', 'commerce-market-catalog']));
      const callers = EffectArray.sort(new Set([...declared, ...gatewayClientCallerUnits()]), Order.String);
      const environments = serviceEnvironments();
      const setups = new Set(environments.keys());
      const configured = EffectArray.sort(
        OWNER_RUNTIME_CONFIGURATIONS.map(({ unitId }) => unitId),
        Order.String,
      );

      expect(configured).toStrictEqual(callers);
      for (const configuration of OWNER_RUNTIME_CONFIGURATIONS) {
        const { credentialVariables, moduleCredentialVariable, operatorValues, unitId } = configuration;
        const expected = ownerRuntimeSetups(unitId, setups);
        const moduleReference = `\${migrator_${moduleCredentialVariable}}`;
        const moduleHolders = [...environments]
          .filter(([, environment]) => environment['ONTOS_GATEWAY_MODULE_API_KEY'] === moduleReference)
          .map(([setup]) => setup);
        // A `worker-only` unit's request service receives no module credential; its Outbox Worker alone holds it.
        expect(moduleHolders).toStrictEqual(
          requestServiceHoldsModuleCredential(configuration) ? expected : expected.filter((setup) => setup !== unitId),
        );
        // Only the deployments that hold the module credential call other modules, so only they get the Shell base.
        for (const setup of moduleHolders) {
          expect(environments.get(setup)?.[SHELL_GATEWAY_BASE_URL_VARIABLE]).toContain(
            'shellsuperapp:3020/shell-super-app-api',
          );
        }
        const secretHolders = secretHolderSetups(unitId, setups);
        const heldBy = (keys: readonly string[], holdingSetups: readonly string[]) => {
          for (const key of keys) {
            const holders = [...environments]
              .filter(([, environment]) =>
                Object.entries(environment).some(([name, value]) => name === key || value.includes(key)),
              )
              .map(([setup]) => setup);
            expect(holders).toStrictEqual(holdingSetups);
            for (const setup of holdingSetups) {
              expect(environments.get(setup)?.[key]).toBe(`\${migrator_${key}}`);
            }
          }
        };
        heldBy([...credentialVariables, ...operatorValues.map(({ variable }) => variable)], secretHolders);
        // What only a worker reads never reaches the unit's request service.
        heldBy(
          configuration.workerCredentialVariables ?? [],
          secretHolders.filter((setup) => setup !== unitId),
        );
        // A secret only the request service reads is given to no worker.
        heldBy(configuration.requestServiceCredentialVariables ?? [], [unitId]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 600_000 },
);

/** The hosted owners whose workers hold a module credential, with the host entry binding of each. */
const HOSTED_OWNER_CREDENTIALS = [
  { binding: 'partyRegistryOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_PARTY_REGISTRY' },
  {
    binding: 'commerceCustomerContextOutboxWorkerEntry',
    variable: 'ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CUSTOMER_CONTEXT',
  },
  { binding: 'privacyOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_PRIVACY' },
  { binding: 'commerceOrderOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_ORDER' },
  { binding: 'paymentOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_PAYMENT' },
  { binding: 'symmyIntegrationOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_SYMMY_INTEGRATION' },
  { binding: 'channelPublicationOutboxWorkerEntry', variable: 'ONTOS_GATEWAY_MODULE_API_KEY_CHANNEL_PUBLICATION' },
] as const;

it.effect('hands the stage host each hosted owner credential under its own name and never the shared one', () =>
  Effect.gen(function* hostReceivesPerUnitCredentials() {
    const source = readFileSync(zeropsYamlPath, 'utf-8');
    const generated = yield* Effect.promise(() =>
      Promise.resolve(generateOutboxWorkerDeployment(fileURLToPath(new URL('../../', import.meta.url)), source)),
    );
    const hostEnvironment = serviceEnvironments().get(OUTBOX_WORKER_HOST.stageSetup);

    expect(hostEnvironment?.['ONTOS_GATEWAY_MODULE_API_KEY']).toBeUndefined();
    for (const { binding, variable } of HOSTED_OWNER_CREDENTIALS) {
      expect(hostEnvironment?.[variable]).toBe(`\${migrator_${variable}}`);
      // The host entry runs that owner's layer under its own variable; the host runtime maps the shared name onto it.
      expect(generated.hostEntry).toMatch(
        new RegExp(`hostedOutboxWorkerEntry\\(\\s*${binding},\\s*'${variable}',?\\s*\\)`, 'u'),
      );
    }
    // Inventory makes no delegated calls, so its entry runs without a module credential.
    expect(generated.hostEntry).toContain('\n    inventoryOutboxWorkerEntry,\n');
    expect(readFileSync(hostEntryPath, 'utf-8')).toBe(generated.hostEntry);
  }),
);

const bindingFor = (sourceAppId: string, providerKeyId = `key-${sourceAppId}`) => ({
  compositionRevision: 'a'.repeat(64),
  providerKeyId,
  sourceAppId,
  sourceBuildMarker: `build-${sourceAppId}`,
});
const expectedBindings = OWNER_RUNTIME_CONFIGURATIONS.map(({ unitId }) => bindingFor(unitId));

it('accepts exactly one Shell binding per module credential, all for one composition revision', () => {
  expect(gatewayModuleBindingsProblem(JSON.stringify(expectedBindings))).toBeUndefined();
  expect(gatewayModuleBindingsProblem('not json')).toMatch(/JSON array/u);
  expect(gatewayModuleBindingsProblem(JSON.stringify(expectedBindings.slice(1)))).toMatch(/exactly one binding/u);
  expect(gatewayModuleBindingsProblem(JSON.stringify([...expectedBindings, bindingFor('privacy')]))).toMatch(
    /exactly one binding/u,
  );
  expect(
    gatewayModuleBindingsProblem(
      JSON.stringify(expectedBindings.map((binding) => ({ ...binding, providerKeyId: 'shared-key' }))),
    ),
  ).toMatch(/own provider key/u);
  expect(
    gatewayModuleBindingsProblem(
      JSON.stringify(
        expectedBindings.map((binding, index) =>
          index === 0 ? { ...binding, compositionRevision: 'b'.repeat(64) } : binding,
        ),
      ),
    ),
  ).toMatch(/same composition revision/u);
});

it('gives the values only an Outbox Worker reads to that worker and the stage host alone', () => {
  const environments = serviceEnvironments();

  for (const { unitId, variables } of WORKER_OPERATOR_VALUES) {
    for (const variable of variables) {
      const holders = [...environments].filter(([, environment]) => variable in environment).map(([setup]) => setup);

      expect(holders).toStrictEqual([`${unitId}-worker`, OUTBOX_WORKER_HOST.stageSetup]);
      for (const setup of holders) {
        expect(environments.get(setup)?.[variable]).toBe(`\${migrator_${variable}}`);
      }
    }
  }
});

it('gives the values a unit reads in both its processes to them and the stage host from the migrator', () => {
  const environments = serviceEnvironments();

  for (const { unitId, variables } of UNIT_RUNTIME_VALUES) {
    for (const variable of variables) {
      const holders = [...environments].filter(([, environment]) => variable in environment).map(([setup]) => setup);

      expect(holders).toStrictEqual([unitId, `${unitId}-worker`, OUTBOX_WORKER_HOST.stageSetup]);
      for (const setup of holders) {
        expect(environments.get(setup)?.[variable]).toBe(`\${migrator_${variable}}`);
      }
    }
  }
});

it('gives the Shell the module bindings from the migrator and no other service', () => {
  const environments = serviceEnvironments();
  const holders = [...environments]
    .filter(([, environment]) =>
      Object.values(environment).some((value) => value.includes('ONTOS_GATEWAY_MODULE_BINDINGS')),
    )
    .map(([setup]) => setup);

  expect(environments.get('shellsuperapp')?.['ONTOS_GATEWAY_MODULE_BINDINGS']).toBe(
    `\${migrator_ONTOS_GATEWAY_MODULE_BINDINGS}`,
  );
  expect(holders).toStrictEqual(['shellsuperapp']);
});

it('gives the Shell its own secrets from the migrator and no other service', () => {
  const environments = serviceEnvironments();

  expect(SHELL_CREDENTIAL_VARIABLES).toStrictEqual(['ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS']);
  for (const variable of SHELL_CREDENTIAL_VARIABLES) {
    const holders = [...environments]
      .filter(([, environment]) => Object.values(environment).some((value) => value.includes(variable)))
      .map(([setup]) => setup);
    expect(environments.get('shellsuperapp')?.[variable]).toBe(`\${migrator_${variable}}`);
    expect(holders).toStrictEqual(['shellsuperapp']);
  }
});

it('gives the Payment reconciliation and notification values to the Payment units only', () => {
  const environments = serviceEnvironments();
  const paymentUnits = ['payment', 'payment-worker', OUTBOX_WORKER_HOST.stageSetup];

  for (const variable of ['ONTOS_PAYMENT_NOTIFICATION_BASE_URL', 'ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS']) {
    const holders = [...environments]
      .filter(([, environment]) => Object.values(environment).some((value) => value.includes(variable)))
      .map(([setup]) => setup);
    expect(EffectArray.sort(holders, Order.String)).toStrictEqual(EffectArray.sort(paymentUnits, Order.String));
    for (const setup of paymentUnits) {
      expect(environments.get(setup)?.[variable]).toBe(`\${migrator_${variable}}`);
    }
  }
});

it('retires the per-owner gateway keys, grant lists, principal IDs and caller namespaces', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');

  expect(zeropsYaml).not.toMatch(
    /_GATEWAY_API_KEY|_SERVICE_API_KEY|_SERVICE_GRANTS|_PRINCIPAL_ID|_NAMESPACE_ID|CONSUMER_LEGAL_ENTITY|CONSUMER_TENANT/u,
  );
  expect(zeropsYaml).not.toContain('ONTOS_GATEWAY_RELAY_');
});

it('binds Customer Context, Cart and Pricing to the internal owner API bases they call', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const shellBase = "ONTOS_SHELL_GATEWAY_BASE_URL: 'http://shellsuperapp:3020/shell-super-app-api'";
  const cartBase = "ONTOS_COMMERCE_CART_API_BASE_URL: 'http://commercecart:4115/commerce-cart-api'";
  const bindings: readonly (readonly [readonly string[], readonly string[]])[] = [
    [
      [commerceCustomerContextSetup, `${commerceCustomerContextSetup}-worker`, OUTBOX_WORKER_HOST.stageSetup],
      [cartBase, "ONTOS_COMMERCE_ORDER_API_BASE_URL: 'http://commerceorder:4116/commerce-order-api'", shellBase],
    ],
    [
      ['commerce-cart'],
      [
        "ONTOS_CATALOG_API_BASE_URL: 'http://catalog:4105/catalog-api'",
        "ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: 'http://commercecustomercontext:4101/commerce-customer-context-api'",
        shellBase,
      ],
    ],
    [['pricing'], [shellBase]],
  ];

  for (const [setups, lines] of bindings) {
    for (const setup of setups) {
      const block = serviceBlock(zeropsYaml, setup);
      for (const line of lines) {
        expect(block).toContain(`        ${line}\n`);
      }
    }
  }
});

it('resolves every provider service id by topology name', () => {
  const pushUnits = readFileSync(new URL('../push-zerops-units.sh', import.meta.url), 'utf-8');
  expect(pushUnits).toContain('active-composition:publish stage-service-id --setup "$unit"');
  // Neither dedicated workers nor the combined host may be given a public subdomain.
  expect(pushUnits).toContain(`    *-worker | ${OUTBOX_WORKER_HOST.stageSetup}) ;;`);
});

it('declares no dedicated Price Group worker once the module has no Outbox Worker left (O62)', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  // Price Group Catalog's only worker was the legacy business-permission containment mirror; with it
  // gone the module has no dedicated worker and no hosted entry, and no stale service may remain.
  expect(zeropsYaml).not.toContain(`setup: 'price-group-catalog-worker'`);
  const imports = readFileSync(zeropsImportPath, 'utf-8');
  expect(imports).not.toContain('hostname: pricegroupcatalogworker');
  const hostEntry = readFileSync(hostEntryPath, 'utf-8');
  expect(hostEntry).not.toContain('priceGroupCatalogOutboxWorkerEntry');
});

it('runs every owner worker in one Outbox Worker host service beside the dedicated workers', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const host = serviceBlock(zeropsYaml, 'outbox-worker-host');

  expect(host).toContain(`zerops:materialize --app 'outbox-worker-host' --package 'app' --package-dir '.' --worker`);
  expect(host).toContain(`- 'app/.zerops/runtime/outbox-worker-host'`);
  expect(host).toContain(`OUTBOX_WORKER_HEALTH_PORT: '4100'`);
  expect(host).toContain(runtimeDatabaseUrl);
  // Commerce's worker reaches Price Group Catalog, so the host carries its binding too.
  expect(host).toContain(`ONTOS_PRICE_GROUP_CATALOG_BASE_URL: 'http://pricegroupcatalog:4108/price-group-catalog-api'`);
  expect(host).toContain("start: sh -c 'cd app/.zerops/runtime/outbox-worker-host");
  expect(host.match(/path: '\/live'/gu)).toHaveLength(2);
  // The dedicated Outbox Worker mode keeps deploying each owner's own worker.
  for (const worker of [PARTY_REGISTRY_WORKER_SETUP, 'commerce-customer-context-worker']) {
    expect(serviceBlock(zeropsYaml, worker)).toContain('--worker');
  }
});

it('builds every Node service with the pinned toolchain and ships Node instead of downloading it at start', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const node = /^node = "(?<node>[^"]+)"$/mu.exec(readFileSync(new URL('../../.mise.toml', import.meta.url), 'utf-8'))
    ?.groups?.['node'];
  const pnpm = /"packageManager": "pnpm@(?<pnpm>[^"+]+)"/u.exec(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
  )?.groups?.['pnpm'];
  const nodeServices = zeropsYaml
    .split(/(?=^ {2}- setup:)/mu)
    .filter((block) => block.includes('install-zerops-node.sh'));

  expect(nodeServices.length).toBeGreaterThan(10);
  for (const block of nodeServices) {
    expect(block).toContain(`install-zerops-node.sh ${node} ${pnpm}\n`);
    expect(block).toContain(`cp -a "$HOME/.local/node-${node}/bin" "$HOME/.local/node-${node}/lib" `);
    expect(block).toContain('node scripts/verify-zerops-workspace-install.mts');
    expect(block).toContain('sudo apk add --no-cache curl libstdc++ libatomic');
    expect(block).toContain(
      "    run:\n      base: 'nodejs@24'\n      prepareCommands:\n        - sudo apk add --no-cache libatomic\n",
    );
    expect(block).toMatch(/start: sh -c '.*PATH="\$PWD\/[^"]*node\/bin:\$PATH" exec /u);
    expect(block).not.toContain('initCommands');
    expect(block).not.toMatch(/virtual-store|VIRTUAL_STORE|--force|reset-workspace-dependencies/u);
  }
});

it('fails every app build whose Zephyr upload fails', () => {
  const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
  const appBuilds = zeropsYaml.split(/(?=^ {2}- setup:)/mu).filter((block) => / run build$/mu.test(block));

  expect(appBuilds.length).toBeGreaterThan(8);
  for (const block of appBuilds) {
    expect(block).toMatch(/^ {4}build:\n(?: {6}.*\n)*? {6}envVariables:\n(?: {8}.*\n)*? {8}ZE_FAIL_BUILD: 'true'\n/mu);
  }
});

it.effect('ships every package available to the native migration inventory', () =>
  Effect.gen(function* nativeMigrationArtifactCoverage() {
    const migrator = serviceBlock(readFileSync(zeropsYamlPath, 'utf-8'), 'migrator');
    const streams = yield* loadApplicationMigrationInventory();
    const migratedPackages = streams.map(({ directory }) => directory);
    expect(migratedPackages).toContain('verticals/catalog');
    for (const directory of new Set(migratedPackages)) {
      expect(migrator).toMatch(new RegExp(`^ +- 'app/(?:${directory}|${directory.split('/')[0]})'$`, 'mu'));
    }
    expect(migrator).toContain("- 'app/topology'");
  }).pipe(Effect.provide(NodeServices.layer)),
);

// Zerops caps hostnames at 25 characters, so stage runs this worker under an abbreviated name.
// Units that serve no public route: the migrator, the Outbox Worker host and the Cloudflare Tunnel connector.
const PRIVATE_SETUPS = new Set(['cloudflared', 'migrator', 'outbox-worker-host']);
const INFRASTRUCTURE_HOSTNAMES = new Set(['db18', 'spicedb']);

const hostnameOf = (setup: string) =>
  setup === 'commerce-customer-context-worker' ? 'commercecstmrcntxtworker' : setup.replaceAll('-', '');

it('declares a public subdomain at service creation for every non-worker unit and never for a worker', () => {
  const units = Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(readFileSync(zeropsYamlPath, 'utf-8'))).zerops.filter(
    ({ setup }) => setup !== 'spicedb',
  );
  const { services: declared } = Schema.decodeUnknownSync(ZeropsImportSchema)(
    parse(readFileSync(new URL('../../zerops-import.yaml', import.meta.url), 'utf-8')),
  );
  // The shared data plane: PostgreSQL has no unit, and SpiceDB's Docker VM runs the image its
  // unit pins.
  expect(
    declared
      .filter(({ hostname }) => INFRASTRUCTURE_HOSTNAMES.has(hostname))
      .map(
        ({ enableSubdomainAccess = false, hostname, type }) => `${hostname} ${type} ${String(enableSubdomainAccess)}`,
      ),
  ).toStrictEqual(['db18 postgresql:single@18 false', 'spicedb docker@26.1.5 false']);
  const services = declared.filter(({ hostname }) => !INFRASTRUCTURE_HOSTNAMES.has(hostname));
  expect(services).toHaveLength(units.length);
  expect(
    new Set(
      services.map(
        ({ enableSubdomainAccess = false, hostname, type }) => `${hostname} ${type} ${String(enableSubdomainAccess)}`,
      ),
    ),
  ).toEqual(
    new Set(
      units.map(
        ({ run, setup }) =>
          `${hostnameOf(setup)} ${run.base} ${String(!setup.endsWith('-worker') && !PRIVATE_SETUPS.has(setup))}`,
      ),
    ),
  );
  for (const service of services) {
    expect(service.hostname).toMatch(/^[a-z0-9]{1,25}$/u);
  }
  // Services reach each other by Zerops hostname, which never contains a hyphen.
  const hostnames = new Set(services.map(({ hostname }) => hostname));
  for (const [, host] of readFileSync(zeropsYamlPath, 'utf-8').matchAll(/http:\/\/(?<host>[^/:']+):/gu)) {
    expect(hostnames).toContain(host);
  }
});

it('keeps module origins out of the Shell build so new approved modules require no Shell deployment', () => {
  const shellBlock = serviceBlock(readFileSync(zeropsYamlPath, 'utf-8'), 'shellsuperapp');
  const shellBuild = shellBlock.slice(0, shellBlock.indexOf('\n    deploy:'));
  expect(shellBuild).not.toContain('ULTRAMODERN_PUBLIC_URL_');
  expect(shellBuild).not.toContain('_zeropsSubdomain');
});

it.effect('pushes every Zerops setup with the deploying environment named in its builds and runtimes', () =>
  Effect.gen(function* materializedEnvironment() {
    const zeropsYaml = readFileSync(zeropsYamlPath, 'utf-8');
    const stageLine = `${DEPLOYMENT_ENVIRONMENT_VARIABLE}: stage`;
    const stageCount = zeropsYaml.split(stageLine).length - 1;
    expect(stageCount).toBeGreaterThan(0);
    // The committed file is stage's, byte for byte.
    expect(yield* materializeZeropsEnvironment(zeropsYaml, { environment: 'stage' })).toBe(zeropsYaml);
    // Production names itself and reaches its TLS SpiceDB endpoint, and changes nothing else.
    const productionEndpoint = 'spicedb.production.example:443';
    const production = yield* materializeZeropsEnvironment(zeropsYaml, {
      environment: 'production',
      spiceDbEndpoint: productionEndpoint,
    });
    const stageEndpointLine = `${SPICEDB_ENDPOINT_VARIABLE}: 'spicedb:50051'`;
    const productionEndpointLine = `${SPICEDB_ENDPOINT_VARIABLE}: '${productionEndpoint}'`;
    const certificateLine = `SPICEDB_CA_CERT: \${spicedb_SPICEDB_GRPC_TLS_CERT}`;
    expect(production.includes(stageLine)).toBe(false);
    expect(production.includes(stageEndpointLine)).toBe(false);
    // Every runtime keeps pinning the gRPC certificate; nothing reaches SpiceDB in plaintext.
    expect(production.split(certificateLine).length - 1).toBe(zeropsYaml.split(stageEndpointLine).length - 1);
    expect(production.includes('SPICEDB_INSECURE')).toBe(false);
    expect(production.split(`${DEPLOYMENT_ENVIRONMENT_VARIABLE}: production`).length - 1).toBe(stageCount);
    expect(production.split(productionEndpointLine).length - 1).toBe(zeropsYaml.split(stageEndpointLine).length - 1);
    expect(
      production
        .replaceAll(`${DEPLOYMENT_ENVIRONMENT_VARIABLE}: production`, stageLine)
        .replaceAll(productionEndpointLine, stageEndpointLine),
    ).toBe(zeropsYaml);
    const missing = yield* Effect.flip(
      materializeZeropsEnvironment('zerops:\n  - setup: api\n', { environment: 'stage' }),
    );
    expect(missing.message).toContain(DEPLOYMENT_ENVIRONMENT_VARIABLE);
    const schemeEndpoint = yield* Effect.flip(
      materializeZeropsEnvironment(zeropsYaml, { environment: 'production', spiceDbEndpoint: 'https://spicedb:443' }),
    );
    expect(schemeEndpoint.message).toContain('host:port');

    const pushUnits = readFileSync(new URL('../push-zerops-units.sh', import.meta.url), 'utf-8');
    expect(pushUnits).toContain('--zerops-yaml-path "$ZEROPS_YAML_PATH"');
  }),
);

it.effect('passes a custom reviewed intent to only the remote host build in the provider copy', () =>
  Effect.gen(function* remoteHostReleaseIntent() {
    const source = readFileSync(zeropsYamlPath, 'utf-8');
    const compositionIntentFile = 'topology/custom-reviewed-release.json';
    const materialized = yield* materializeZeropsEnvironment(source, { compositionIntentFile, environment: 'stage' });
    const documentSchema = Schema.Struct({
      zerops: Schema.Array(
        Schema.Struct({
          build: Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
          run: Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
          setup: Schema.String,
        }),
      ),
    });
    const document = Schema.decodeUnknownSync(documentSchema)(parse(materialized));
    const host = document.zerops.find(({ setup }) => setup === OUTBOX_WORKER_HOST.stageSetup);
    expect(host?.build.envVariables?.['COMPOSITION_INTENT_FILE']).toBe(compositionIntentFile);
    for (const service of document.zerops) {
      expect(service.run.envVariables?.['COMPOSITION_INTENT_FILE']).toBeUndefined();
      if (service.setup !== OUTBOX_WORKER_HOST.stageSetup) {
        expect(service.build.envVariables?.['COMPOSITION_INTENT_FILE']).toBeUndefined();
      }
    }
    expect(readFileSync(zeropsYamlPath, 'utf-8')).toBe(source);
    for (const intentFile of ['', '../outside.json', '/outside.json']) {
      const rejected = yield* materializeZeropsEnvironment(source, {
        compositionIntentFile: intentFile,
        environment: 'stage',
      }).pipe(Effect.flip);
      expect(rejected.message).toContain('workspace-relative');
    }
  }),
);

it('connects Assortment only as its dedicated request identity', () => {
  const assortment = serviceEnvironments().get('assortment') ?? {};
  expect(databaseUrlKeys(assortment)).toStrictEqual(['ASSORTMENT_DATABASE_URL']);
  expect(assortment['ASSORTMENT_DATABASE_URL']).toBe(
    identityUrl('assortment_runtime', 'migrator_ASSORTMENT_DB_PASSWORD'),
  );
});

it('connects Party Registry only as its dedicated request identity', () => {
  const party = serviceEnvironments().get('party-registry') ?? {};

  expect(databaseUrlKeys(party)).toStrictEqual(['PARTY_REGISTRY_DATABASE_URL']);
  expect(party['PARTY_REGISTRY_DATABASE_URL']).toBe(
    identityUrl('party_registry_runtime', 'migrator_PARTY_REGISTRY_DB_PASSWORD'),
  );
});

it('connects the Party Registry worker only as its worker identity and the host with both', () => {
  const environments = serviceEnvironments();
  const workerUrl = identityUrl('party_registry_worker', 'migrator_PARTY_REGISTRY_WORKER_DB_PASSWORD');

  expect(databaseUrlKeys(environments.get(PARTY_REGISTRY_WORKER_SETUP) ?? {})).toStrictEqual([
    'PARTY_REGISTRY_WORKER_DATABASE_URL',
  ]);
  expect(environments.get(PARTY_REGISTRY_WORKER_SETUP)?.['PARTY_REGISTRY_WORKER_DATABASE_URL']).toBe(workerUrl);
  const host = environments.get(OUTBOX_WORKER_HOST.stageSetup) ?? {};
  expect(databaseUrlKeys(host)).toStrictEqual(['DATABASE_URL', 'PARTY_REGISTRY_WORKER_DATABASE_URL']);
  expect(host['PARTY_REGISTRY_WORKER_DATABASE_URL']).toBe(workerUrl);
});

it('gives the Shell its gateway issuer identity next to the shared runtime role', () => {
  const shell = serviceEnvironments().get('shellsuperapp') ?? {};

  expect(databaseUrlKeys(shell)).toStrictEqual(['DATABASE_URL', 'SHELL_GATEWAY_ISSUER_DATABASE_URL']);
  expect(shell['SHELL_GATEWAY_ISSUER_DATABASE_URL']).toBe(
    identityUrl('shell_gateway_issuer', 'migrator_SHELL_GATEWAY_ISSUER_DB_PASSWORD'),
  );
});

it('lets only the migrator hold every database identity URL', () => {
  const environments = serviceEnvironments();
  const holders = [...environments].filter(
    ([, environment]) => databaseUrlKeys(environment).length === DATABASE_URL_KEYS.length,
  );

  expect(holders.map(([setup]) => setup)).toStrictEqual(['migrator']);
  // Zerops resolves a service's own variables without the hostname prefix, so the migrator, which owns
  // the identity passwords as its sensitive secrets, references `${<KEY>}` rather than `${migrator_<KEY>}`.
  expect(environments.get('migrator')).toMatchObject({
    ASSORTMENT_DATABASE_URL: identityUrl('assortment_runtime', 'ASSORTMENT_DB_PASSWORD'),
    ASSORTMENT_WORKER_DATABASE_URL: identityUrl('assortment_worker', 'ASSORTMENT_WORKER_DB_PASSWORD'),
    PARTY_REGISTRY_DATABASE_URL: identityUrl('party_registry_runtime', 'PARTY_REGISTRY_DB_PASSWORD'),
    PARTY_REGISTRY_WORKER_DATABASE_URL: identityUrl('party_registry_worker', 'PARTY_REGISTRY_WORKER_DB_PASSWORD'),
    SHELL_GATEWAY_ISSUER_DATABASE_URL: identityUrl('shell_gateway_issuer', 'SHELL_GATEWAY_ISSUER_DB_PASSWORD'),
  });
});

it('references each identity password only from the migrator and the services that own it', () => {
  const environments = serviceEnvironments();
  const owners = {
    ASSORTMENT_DB_PASSWORD: ['migrator', 'assortment'],
    // Only the migrator's release step builds Assortment's staff search units as the Assortment worker.
    ASSORTMENT_WORKER_DB_PASSWORD: ['migrator'],
    PARTY_REGISTRY_DB_PASSWORD: ['migrator', 'party-registry'],
    PARTY_REGISTRY_WORKER_DB_PASSWORD: ['migrator', PARTY_REGISTRY_WORKER_SETUP, OUTBOX_WORKER_HOST.stageSetup],
    SHELL_GATEWAY_ISSUER_DB_PASSWORD: ['migrator', 'shellsuperapp'],
  };

  for (const [secretKey, expected] of Object.entries(owners)) {
    const reference = new RegExp(`\\$\\{(?:migrator_)?${secretKey}\\}`, 'u');
    const referencing = [...environments]
      .filter(([, environment]) => Object.values(environment).some((value) => reference.test(value)))
      .map(([setup]) => setup);
    expect(referencing).toStrictEqual(expected);
  }
});

it('declares no project-level variable that could carry a database credential', () => {
  const deployment = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readFileSync(zeropsYamlPath, 'utf-8')),
  );
  const imports = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readFileSync(zeropsImportPath, 'utf-8')),
  );

  // Every service inherits project variables, so identity passwords stay service secrets on the migrator.
  expect(Object.keys(deployment)).toStrictEqual(['zerops']);
  expect(Object.keys(imports)).toStrictEqual(['services']);
  expect(readFileSync(zeropsImportPath, 'utf-8')).not.toMatch(/envVariables|DB_PASSWORD|DATABASE_URL/u);
});
