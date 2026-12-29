import { readFileSync } from 'node:fs';

import { Array as Arr, ConfigProvider, Effect, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { isMap, parse, parseDocument, YAMLMap, YAMLSeq } from 'yaml';

import {
  DEPLOYMENT_ENVIRONMENT_VARIABLE,
  materializeZeropsEnvironment,
  materializeZeropsSetupFiles,
  SPICEDB_ENDPOINT_VARIABLE,
  SYMMY_INGRESS_VARIABLE,
  SYMMY_SOURCE_SYNC_PROCESSING_VARIABLE,
  ZeropsEnvironmentMaterializationError,
} from '../materialize-zerops-environment.mts';
import { DEMO_FIXTURES_ENABLED_VARIABLE, N1_STOREFRONT_ORIGIN_VARIABLE } from '../zerops/deployment-profile.mts';
import { readZeropsDeploymentYaml } from './zerops-deployment.fixture.mts';
import { processEnvironment } from '../zerops/app-host.mts';
import {
  declaresModuleCalls,
  OWNER_RUNTIME_CONFIGURATIONS,
  UNIT_RUNTIME_VALUES,
  WORKER_OPERATOR_VALUES,
} from '../ops/owner-runtime-configuration.mts';
import { loadStorefrontClientTokenLimits } from '../../apps/shell-super-app/api/auth/storefront-client/limits.ts';
import {
  channelRouteKeys,
  channelRouteLimits,
} from '../../verticals/commerce-storefront-api/api/ingress/channel-routes.ts';

const outboxWorker = 'outbox-worker-host';
const zeropsImportPath = new URL('../../zerops-import.yaml', import.meta.url);
const ZeropsYamlSchema = Schema.Struct({
  zerops: Schema.Array(Schema.Struct({ run: Schema.Struct({ base: Schema.String }), setup: Schema.String })),
});
const ServiceEnvironmentSchema = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      run: Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
      setup: Schema.String,
    }),
  ),
});
/** The database identity URLs; only the application container holds all of them. */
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
    Schema.decodeUnknownSync(ServiceEnvironmentSchema)(parse(readZeropsDeploymentYaml())).zerops.map(
      ({ run, setup }) => [setup, run.envVariables ?? {}],
    ),
  );

const databaseUrlKeys = (environment: Readonly<Record<string, string>>) =>
  DATABASE_URL_KEYS.filter((key) => environment[key] !== undefined);

const serviceNode = (zeropsYaml: string, setup: string) => {
  const services = Schema.decodeUnknownSync(Schema.instanceOf(YAMLSeq))(parseDocument(zeropsYaml).get('zerops', true));
  const matches = services.items.filter((item) => isMap(item) && item.get('setup') === setup);
  expect(matches).toHaveLength(1);
  return Schema.decodeUnknownSync(Schema.instanceOf(YAMLMap))(matches[0]);
};

/** The checked-in zerops.yaml and every setup file materialized from it for stage and production. */
const everyDeploymentYaml = Effect.gen(function* everyDeploymentYaml() {
  const source = readZeropsDeploymentYaml();
  const stage = yield* materializeZeropsSetupFiles(source, { environment: 'stage' });
  const production = yield* materializeZeropsSetupFiles(source, {
    environment: 'production',
    spiceDbEndpoint: 'spicedb.production.example:443',
  });
  return [source, ...stage.map(({ file }) => file), ...production.map(({ file }) => file)];
});

/** Zerops's duration syntax (`10s`, `3m`, `1h0m0s`) in seconds; anything else is not a duration. */
const DURATION = /^(?:(?<hours>\d+)h)?(?:(?<minutes>\d+)m)?(?:(?<seconds>\d+)s)?$/u;
const durationSeconds = (value: string): number | undefined => {
  const groups = value === '' ? undefined : DURATION.exec(value)?.groups;
  return groups === undefined
    ? undefined
    : Number(groups['hours'] ?? 0) * 3600 + Number(groups['minutes'] ?? 0) * 60 + Number(groups['seconds'] ?? 0);
};
/** Zerops refuses a probe `retryPeriod` outside 10 s to 1 h: the whole build-and-deploy request answers 400. */
const RETRY_PERIOD_SECONDS = { max: 3600, min: 10 } as const;
const retryPeriodAccepted = (value: string) => {
  const seconds = durationSeconds(value);
  return seconds !== undefined && seconds >= RETRY_PERIOD_SECONDS.min && seconds <= RETRY_PERIOD_SECONDS.max;
};

it('accepts only probe retry periods Zerops accepts', () => {
  expect(['10s', '1m', '1h', '1h0m0s'].every(retryPeriodAccepted)).toBe(true);
  expect(['2s', '9s', '1h0m1s', '2h', '10', ''].some(retryPeriodAccepted)).toBe(false);
});

it.effect('keeps every readiness and health check retry period within the 10 s to 1 h Zerops accepts', () =>
  Effect.gen(function* probeRetryPeriods() {
    const yamls = yield* everyDeploymentYaml;
    let checked = 0;
    for (const yaml of yamls) {
      const { zerops } = yield* Schema.decodeUnknownEffect(ZeropsYamlSchema)(parse(yaml));
      for (const { setup } of zerops) {
        const service = serviceNode(yaml, setup);
        for (const probe of [
          ['deploy', 'readinessCheck'],
          ['run', 'readinessCheck'],
          ['run', 'healthCheck'],
        ]) {
          const period = service.getIn([...probe, 'retryPeriod']);
          if (period !== undefined) {
            checked += 1;
            const value = yield* Schema.decodeUnknownEffect(Schema.String)(period);
            expect(retryPeriodAccepted(value), `${setup} ${probe.join('.')}.retryPeriod ${value}`).toBe(true);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  }),
);

it.effect('materializes every Zerops setup with the deploying environment named in its builds and runtimes', () =>
  Effect.gen(function* materializedEnvironment() {
    const zeropsYaml = readZeropsDeploymentYaml();
    const source = parseDocument(zeropsYaml);
    // Every setup file stays within Zerops' 50 kB limit; rejoined they are the whole deployment.
    const pushedFiles = (files: readonly { readonly file: string; readonly setup: string }[]) => {
      expect(files.map(({ setup }) => setup)).toEqual(
        Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(zeropsYaml)).zerops.map(({ setup }) => setup),
      );
      for (const { file } of files) {
        expect(new TextEncoder().encode(file).byteLength).toBeLessThan(50_000);
      }
      return `zerops:\n${files.map(({ file }) => file.replace(/^zerops:\n/u, '')).join('')}`;
    };
    const stage = pushedFiles(yield* materializeZeropsSetupFiles(zeropsYaml, { environment: 'stage' }));
    expect(yield* Schema.decodeUnknownEffect(Schema.Unknown)(parse(stage))).toEqual(
      yield* Schema.decodeUnknownEffect(Schema.Unknown)(parse(zeropsYaml)),
    );
    const productionEndpoint = 'spicedb.production.example:443';
    const production = pushedFiles(
      yield* materializeZeropsSetupFiles(zeropsYaml, {
        environment: 'production',
        spiceDbEndpoint: productionEndpoint,
      }),
    );
    const actual = parseDocument(production);
    const { zerops } = yield* Schema.decodeUnknownEffect(ZeropsYamlSchema)(parse(zeropsYaml));
    let environmentCount = 0;
    let endpointCount = 0;
    let ingressCount = 0;
    let sourceSyncCount = 0;
    let demoOnlyCount = 0;
    for (const [index] of zerops.entries()) {
      for (const phase of ['build', 'run']) {
        const environment = ['zerops', index, phase, 'envVariables'];
        const target = [...environment, DEPLOYMENT_ENVIRONMENT_VARIABLE];
        if (source.hasIn(target)) {
          expect(source.getIn(target)).toBe('stage');
          expect(actual.getIn(target)).toBe('production');
          source.setIn(target, 'production');
          environmentCount += 1;
        }
        const endpoint = [...environment, SPICEDB_ENDPOINT_VARIABLE];
        if (source.hasIn(endpoint)) {
          expect(actual.getIn(endpoint)).toBe(productionEndpoint);
          expect(actual.getIn([...environment, 'SPICEDB_CA_CERT'])).toBe(
            source.getIn([...environment, 'SPICEDB_CA_CERT']),
          );
          expect(actual.hasIn([...environment, 'SPICEDB_INSECURE'])).toBe(false);
          source.setIn(endpoint, productionEndpoint);
          endpointCount += 1;
        }
        const ingress = [...environment, SYMMY_INGRESS_VARIABLE];
        if (source.hasIn(ingress)) {
          expect(actual.getIn(ingress)).toBe('0');
          source.setIn(ingress, '0');
          ingressCount += 1;
        }
        for (const demoOnly of [DEMO_FIXTURES_ENABLED_VARIABLE, N1_STOREFRONT_ORIGIN_VARIABLE]) {
          const path = [...environment, demoOnly];
          if (source.hasIn(path)) {
            expect(actual.hasIn(path)).toBe(false);
            source.deleteIn(path);
            demoOnlyCount += 1;
          }
        }
        const sourceSync = [...environment, SYMMY_SOURCE_SYNC_PROCESSING_VARIABLE];
        if (source.hasIn(sourceSync)) {
          expect(source.getIn(sourceSync)).toBe('true');
          expect(actual.hasIn(sourceSync)).toBe(false);
          source.deleteIn(sourceSync);
          sourceSyncCount += 1;
        }
      }
    }
    expect(environmentCount).toBeGreaterThan(0);
    expect(endpointCount).toBeGreaterThan(0);
    expect(ingressCount).toBeGreaterThan(0);
    expect(sourceSyncCount).toBeGreaterThan(0);
    expect(demoOnlyCount).toBe(2);
    expect(yield* Schema.decodeUnknownEffect(Schema.Unknown)(actual.toJS())).toEqual(
      yield* Schema.decodeUnknownEffect(Schema.Unknown)(source.toJS()),
    );
    const missing = yield* Effect.flip(
      materializeZeropsEnvironment('zerops:\n  - setup: api\n', { environment: 'stage' }),
    );
    expect(Schema.is(ZeropsEnvironmentMaterializationError)(missing)).toBe(true);
    const schemeEndpoint = yield* Effect.flip(
      materializeZeropsEnvironment(zeropsYaml, { environment: 'production', spiceDbEndpoint: 'https://spicedb:443' }),
    );
    expect(Schema.is(ZeropsEnvironmentMaterializationError)(schemeEndpoint)).toBe(true);
  }),
);

it('connects the application container to each database identity only through its own URL', () => {
  const app = serviceEnvironments().get('app') ?? {};

  expect(databaseUrlKeys(app)).toStrictEqual(DATABASE_URL_KEYS);
  expect(app['DATABASE_URL']).toBe(identityUrl('ontos_runtime', 'db18_password'));
  expect(app['COMMERCE_PORTAL_AUTH_DATABASE_URL']).toBe(identityUrl('ontos_runtime', 'db18_password'));
  expect(app['PARTY_REGISTRY_DATABASE_URL']).toBe(
    identityUrl('party_registry_runtime', 'PARTY_REGISTRY_DATABASE_PASSWORD'),
  );
  expect(app['ASSORTMENT_WORKER_DATABASE_URL']).toBe(
    identityUrl('assortment_worker', 'ASSORTMENT_WORKER_DATABASE_PASSWORD'),
  );
  expect(app['PARTY_REGISTRY_WORKER_DATABASE_URL']).toBe(
    identityUrl('party_registry_worker', 'PARTY_REGISTRY_WORKER_DATABASE_PASSWORD'),
  );
  expect(app['SHELL_GATEWAY_ISSUER_DATABASE_URL']).toBe(
    identityUrl('shell_gateway_issuer', 'SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD'),
  );
});

it('uses the superuser only in the admin URLs the application supervisor reads', () => {
  const app = serviceEnvironments().get('app') ?? {};

  expect(app['DATABASE_ADMIN_URL']).toBe(
    `postgresql://\${db18_superUser}:\${db18_superUserPassword}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`,
  );
  const superuserReferences = Object.entries(app)
    .filter(([, value]) => value.includes(`\${db18_superUserPassword}`))
    .map(([key]) => key);
  expect(Arr.sort(superuserReferences, Order.String)).toStrictEqual([
    'COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL',
    'DATABASE_ADMIN_URL',
  ]);
});

it('reads each identity password from the application secrets and references it only there', () => {
  const environments = serviceEnvironments();
  const owners = {
    PARTY_REGISTRY_DATABASE_PASSWORD: ['app'],
    PARTY_REGISTRY_WORKER_DATABASE_PASSWORD: ['app'],
    SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD: ['app'],
  };

  for (const [secretKey, expected] of Object.entries(owners)) {
    const reference = new RegExp(`\\$\\{(?:[a-z0-9]+_)?${secretKey}\\}`, 'u');
    const referencing = [...environments]
      .filter(([, environment]) => Object.values(environment).some((value) => reference.test(value)))
      .map(([setup]) => setup);
    expect(referencing).toStrictEqual(expected);
    // A zerops.yaml variable of the same name would override the app's secret.
    const declaring = [...environments].filter(([, environment]) => Object.hasOwn(environment, secretKey));
    expect(declaring).toStrictEqual([]);
  }
});

it('declares no project-level variable that could carry a database credential', () => {
  const deployment = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readZeropsDeploymentYaml()),
  );
  const imports = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readFileSync(zeropsImportPath, 'utf-8')),
  );

  // Every service inherits project variables, so identity passwords stay secrets of the app service.
  expect(Object.keys(deployment)).toStrictEqual(['zerops']);
  expect(Object.keys(imports)).toStrictEqual(['services']);
  const services = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))(
    imports['services'],
  );
  for (const service of services) {
    expect(service).not.toHaveProperty('envVariables');
  }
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

it.effect('the app serves the storefront token endpoint and every declared Storefront API route a limit', () =>
  Effect.gen(function* storefrontLimits() {
    const app = serviceEnvironments().get('app') ?? {};
    const provider = ConfigProvider.fromUnknown(app);
    yield* loadStorefrontClientTokenLimits.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    for (const routeKey of channelRouteKeys) {
      yield* channelRouteLimits(routeKey).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    }
  }),
);

// Zerops does not resolve a runtime variable that references itself: `KEY: ${KEY}` reaches the process as the
// literal text `${KEY}` and hides the service variable of the same name (it took the AKROS storefront down in
// release G). A service variable is already in the runtime environment; the file must not redeclare it.
it('declares no runtime variable that references its own name', () => {
  const selfReferences = readZeropsDeploymentYaml()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      const separator = line.indexOf(':');
      return separator > 0 && line.slice(separator + 1).includes(`\${${line.slice(0, separator)}}`);
    });
  expect(selfReferences).toEqual([]);
});

it('places relay settings only on their declared owner processes (#2379)', () => {
  for (const [variable, owner, shared] of [
    ['COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID', 'commerce-customer-context', true],
    ['ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED', 'communications', false],
    ['ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS', 'privacy', false],
    ['ONTOS_TAX_BUYER_VAT_STATUS_SOURCES', 'tax', false],
  ] as const) {
    const declarations = OWNER_RUNTIME_CONFIGURATIONS.filter(
      ({ credentialVariables, requestServiceCredentialVariables = [], workerCredentialVariables = [] }) =>
        [...credentialVariables, ...requestServiceCredentialVariables, ...workerCredentialVariables].includes(variable),
    );
    expect(declarations.map(({ unitId }) => unitId)).toEqual([owner]);
    const data = { [owner]: { [variable]: variable } };
    const holders = OWNER_RUNTIME_CONFIGURATIONS.flatMap(({ unitId }) => [[unitId], [outboxWorker, unitId]]).filter(
      (units) => processEnvironment(units, data, {}).environment[variable] === variable,
    );
    expect(holders).toEqual(shared ? [[owner], [outboxWorker, owner]] : [[owner]]);
  }
});

it('gives each owner its shared values in both processes and restricts worker-only and request-only values', () => {
  for (const {
    credentialVariables,
    operatorValues,
    requestServiceCredentialVariables = [],
    unitId,
    workerCredentialVariables = [],
  } of OWNER_RUNTIME_CONFIGURATIONS) {
    const shared = [
      ...credentialVariables,
      ...operatorValues.map(({ variable }) => variable),
      ...(UNIT_RUNTIME_VALUES.find((unit) => unit.unitId === unitId)?.variables ?? []),
    ];
    const worker = [
      ...workerCredentialVariables,
      ...(WORKER_OPERATOR_VALUES.find((unit) => unit.unitId === unitId)?.variables ?? []),
    ];
    const data = {
      [unitId]: Object.fromEntries(
        [...shared, ...worker, ...requestServiceCredentialVariables].map((key) => [key, key]),
      ),
    };
    const request = processEnvironment([unitId], data, {}).environment;
    const host = processEnvironment([outboxWorker, unitId], data, {}).environment;
    for (const key of shared) {
      expect(request[key]).toBe(key);
      expect(host[key]).toBe(key);
    }
    for (const key of worker) {
      expect(request[key]).toBeUndefined();
      expect(host[key]).toBe(key);
    }
    for (const key of requestServiceCredentialVariables) {
      expect(request[key]).toBe(key);
      expect(host[key]).toBeUndefined();
    }
  }
});
