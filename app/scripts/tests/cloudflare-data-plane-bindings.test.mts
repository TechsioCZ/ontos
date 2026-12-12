import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { createWranglerConfig } from '@modern-js/app-tools-extensions/cloudflare/wrangler-config';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
} from '../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { ACTIVE_APPLICATION_COMPOSITION_EDGE_BINDING } from '../../packages/core-runtime/src/modules/active-application-composition-edge.ts';
import {
  CLOUDFLARE_WORKER_CPU_MS,
  CLOUDFLARE_WORKER_OBSERVABILITY,
  createCloudflareDataPlaneBindings,
  createCloudflareWorkerConfig,
} from '../../packages/shared-contracts/tooling/modern-config.ts';

const ASSORTMENT_HYPERDRIVE_ID = 'ULTRAMODERN_CLOUDFLARE_ASSORTMENT_HYPERDRIVE_ID';
const HYPERDRIVE_ID = 'ULTRAMODERN_CLOUDFLARE_HYPERDRIVE_ID';
const PARTY_REGISTRY_HYPERDRIVE_ID = 'ULTRAMODERN_CLOUDFLARE_PARTY_REGISTRY_HYPERDRIVE_ID';
const GATEWAY_ISSUER_HYPERDRIVE_ID = 'ULTRAMODERN_CLOUDFLARE_GATEWAY_ISSUER_HYPERDRIVE_ID';
const SPICEDB_VPC_SERVICE_ID = 'ULTRAMODERN_CLOUDFLARE_SPICEDB_VPC_SERVICE_ID';
const COMPOSITION_KV_ID = 'ULTRAMODERN_CLOUDFLARE_COMPOSITION_KV_ID';
const ASSORTMENT_HYPERDRIVE_CONFIG = 'assortment-hyperdrive-id';
const HYPERDRIVE_CONFIG = 'hyperdrive-id';
const PARTY_REGISTRY_HYPERDRIVE_CONFIG = 'party-registry-hyperdrive-id';
const GATEWAY_ISSUER_HYPERDRIVE_CONFIG = 'gateway-issuer-hyperdrive-id';
const COMPOSITION_KV = 'composition-kv-id';
const COMPOSITION_BINDING = { binding: ACTIVE_APPLICATION_COMPOSITION_EDGE_BINDING, id: COMPOSITION_KV };
const SPICEDB_VPC_SERVICE = 'vpc-service-id';
const PUBLIC_URL = 'ULTRAMODERN_PUBLIC_URL_CATALOG';
const CATALOG_ORIGIN = 'https://ontos-stage-catalog.stage.example.com';
const DEPLOYMENT_ENVIRONMENT = 'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT';
const PRICING_PUBLIC_URL = 'ULTRAMODERN_PUBLIC_URL_PRICING';
const PRICING_WORKER = 'app-pricing';
const GeneratedWranglerObservabilitySchema = Schema.Struct({ name: Schema.String, observability: Schema.Unknown });

const SHARED_HYPERDRIVE = SHARED_RUNTIME_IDENTITY.cloudflareHyperdrive;

const reader =
  (values: Readonly<Record<string, string>>) =>
  (name: string): string | undefined =>
    values[name];

it('binds a data-plane Worker to PostgreSQL, SpiceDB and the published active Application Composition', () => {
  expect(
    createCloudflareDataPlaneBindings(
      reader({
        [COMPOSITION_KV_ID]: COMPOSITION_KV,
        [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
        [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
      }),
      [SHARED_HYPERDRIVE],
    ),
  ).toEqual({
    vpcServices: [{ binding: 'SPICEDB', serviceId: SPICEDB_VPC_SERVICE }],
    wrangler: { hyperdrive: [{ binding: 'HYPERDRIVE', id: HYPERDRIVE_CONFIG }], kv_namespaces: [COMPOSITION_BINDING] },
  });
});

it('builds an infrastructure-only Worker without database, SpiceDB or composition credentials', () => {
  const requested: string[] = [];
  const config = createCloudflareWorkerConfig(
    (name) => {
      requested.push(name);
      return reader({ [PUBLIC_URL]: CATALOG_ORIGIN })(name);
    },
    { cpuMs: CLOUDFLARE_WORKER_CPU_MS.vertical, hyperdrives: [], publicUrlVariable: PUBLIC_URL },
  );
  expect(config.vpcServices).toEqual([]);
  expect(config.wrangler.hyperdrive).toEqual([]);
  expect(config.wrangler.kv_namespaces).toEqual([]);
  expect(config.wrangler.routes).toEqual([{ custom_domain: true, pattern: 'ontos-stage-catalog.stage.example.com' }]);
  expect(config.wrangler.limits).toEqual({ cpu_ms: 100 });
  expect(config.wrangler.workers_dev).toBe(false);
  expect(config.wrangler.preview_urls).toBe(false);
  expect(requested).toEqual([PUBLIC_URL, DEPLOYMENT_ENVIRONMENT]);
});

it('serves every Worker only on its custom domain, off workers.dev and preview URLs, and caps its CPU per request', () => {
  const values = reader({
    [COMPOSITION_KV_ID]: COMPOSITION_KV,
    [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
    [PUBLIC_URL]: CATALOG_ORIGIN,
    [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
  });

  expect(
    createCloudflareWorkerConfig(values, {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.vertical,
      hyperdrives: [SHARED_HYPERDRIVE],
      publicUrlVariable: PUBLIC_URL,
    }),
  ).toEqual({
    vpcServices: [{ binding: 'SPICEDB', serviceId: SPICEDB_VPC_SERVICE }],
    wrangler: {
      compatibility_flags: ['global_fetch_strictly_public'],
      hyperdrive: [{ binding: 'HYPERDRIVE', id: HYPERDRIVE_CONFIG }],
      kv_namespaces: [COMPOSITION_BINDING],
      limits: { cpu_ms: 100 },
      observability: { enabled: false },
      preview_urls: false,
      routes: [{ custom_domain: true, pattern: 'ontos-stage-catalog.stage.example.com' }],
      workers_dev: false,
    },
  });
  expect(
    createCloudflareWorkerConfig(values, {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.shell,
      hyperdrives: [SHARED_HYPERDRIVE],
      publicUrlVariable: PUBLIC_URL,
    }).wrangler.limits,
  ).toEqual({
    cpu_ms: 200,
  });
  expect(
    createCloudflareWorkerConfig(values, {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.largeApiVertical,
      hyperdrives: [SHARED_HYPERDRIVE],
      publicUrlVariable: PUBLIC_URL,
    }).wrangler.limits,
  ).toEqual({
    cpu_ms: 3000,
  });
});

const workerConfigFor = (deploymentEnvironment: Readonly<Record<string, string>>) =>
  createCloudflareWorkerConfig(
    reader({
      [COMPOSITION_KV_ID]: COMPOSITION_KV,
      [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
      [PUBLIC_URL]: CATALOG_ORIGIN,
      [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
      ...deploymentEnvironment,
    }),
    { cpuMs: CLOUDFLARE_WORKER_CPU_MS.shell, hyperdrives: [SHARED_HYPERDRIVE], publicUrlVariable: PUBLIC_URL },
  ).wrangler.observability;

it('keeps every stage Worker invocation in Workers Logs', () => {
  expect(workerConfigFor({ [DEPLOYMENT_ENVIRONMENT]: 'stage' })).toEqual({ enabled: true, head_sampling_rate: 1 });
});

it('states Workers Logs off for production and for builds that deploy nowhere', () => {
  // Explicit `enabled: false`, never an omitted key, so a deploy also undoes a dashboard toggle.
  expect(workerConfigFor({ [DEPLOYMENT_ENVIRONMENT]: 'production' })).toEqual({ enabled: false });
  expect(workerConfigFor({})).toEqual({ enabled: false });
  expect(CLOUDFLARE_WORKER_OBSERVABILITY).toStrictEqual({
    development: { enabled: false },
    production: { enabled: false },
    stage: { enabled: true, head_sampling_rate: 1 },
  });
});

it('refuses a Worker build for an unknown deployment environment', () => {
  expect(() => workerConfigFor({ [DEPLOYMENT_ENVIRONMENT]: 'staging' })).toThrow();
});

it.each([
  ['stage', { enabled: true, head_sampling_rate: 1 }],
  ['production', { enabled: false }],
] as const)('writes the %s Workers Logs setting into the generated wrangler.json', (environment, observability) => {
  const deploy = {
    worker: {
      ...createCloudflareWorkerConfig(
        reader({
          [COMPOSITION_KV_ID]: COMPOSITION_KV,
          [DEPLOYMENT_ENVIRONMENT]: environment,
          [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
          [PRICING_PUBLIC_URL]: 'https://ontos-stage-pricing.stage.example.com',
          [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
        }),
        {
          cpuMs: CLOUDFLARE_WORKER_CPU_MS.vertical,
          hyperdrives: [SHARED_HYPERDRIVE],
          publicUrlVariable: PRICING_PUBLIC_URL,
        },
      ),
      name: PRICING_WORKER,
    },
  };
  const wrangler = Schema.decodeUnknownSync(GeneratedWranglerObservabilitySchema)(
    createWranglerConfig(process.cwd(), { deploy }),
  );
  expect(wrangler).toEqual({ name: PRICING_WORKER, observability });
});

it('refuses a Worker build without its public URL', () => {
  const values = reader({
    [COMPOSITION_KV_ID]: COMPOSITION_KV,
    [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
    [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
  });

  expect(() =>
    createCloudflareWorkerConfig(values, {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.vertical,
      hyperdrives: [SHARED_HYPERDRIVE],
      publicUrlVariable: PUBLIC_URL,
    }),
  ).toThrow(`${PUBLIC_URL} is required for a Cloudflare Worker build`);
});

it.each([
  [HYPERDRIVE_ID, { [COMPOSITION_KV_ID]: COMPOSITION_KV, [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE }],
  [SPICEDB_VPC_SERVICE_ID, { [COMPOSITION_KV_ID]: COMPOSITION_KV, [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG }],
  [COMPOSITION_KV_ID, { [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG, [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE }],
] as const)('refuses a Worker build without %s', (name, values) => {
  expect(() => createCloudflareDataPlaneBindings(reader(values), [SHARED_HYPERDRIVE])).toThrow(
    `${name} is required for a Cloudflare Worker build`,
  );
});

it('generates Commerce without a retired mutable owner binding while preserving native infrastructure bindings', () => {
  const publicUrlVariable = 'ULTRAMODERN_PUBLIC_URL_COMMERCE_CUSTOMER_CONTEXT';
  const deploy = {
    worker: createCloudflareWorkerConfig(
      reader({
        [COMPOSITION_KV_ID]: COMPOSITION_KV,
        [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
        [publicUrlVariable]: 'https://ontos-stage-commerce-customer-context.stage.example.com',
        [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
      }),
      { cpuMs: CLOUDFLARE_WORKER_CPU_MS.largeApiVertical, hyperdrives: [SHARED_HYPERDRIVE], publicUrlVariable },
    ),
  };
  const GeneratedBindingsSchema = Schema.Struct({
    compatibility_flags: Schema.Array(Schema.String),
    dispatch_namespaces: Schema.optional(Schema.Array(Schema.Unknown)),
    hyperdrive: Schema.Array(Schema.Struct({ binding: Schema.String, id: Schema.String })),
    kv_namespaces: Schema.Array(Schema.Struct({ binding: Schema.String, id: Schema.String })),
    services: Schema.optional(Schema.Array(Schema.Struct({ binding: Schema.String, service: Schema.String }))),
    vpc_services: Schema.Array(Schema.Struct({ binding: Schema.String, service_id: Schema.String })),
  });
  const wrangler = Schema.decodeUnknownSync(GeneratedBindingsSchema)(createWranglerConfig(process.cwd(), { deploy }));
  expect(wrangler).toEqual({
    compatibility_flags: ['global_fetch_strictly_public', 'nodejs_compat', 'enable_request_signal'],
    hyperdrive: [{ binding: 'HYPERDRIVE', id: HYPERDRIVE_CONFIG }],
    kv_namespaces: [COMPOSITION_BINDING],
    vpc_services: [{ binding: 'SPICEDB', service_id: SPICEDB_VPC_SERVICE }],
  });
});

const IDENTITY_BINDING_VALUES = {
  [ASSORTMENT_HYPERDRIVE_ID]: ASSORTMENT_HYPERDRIVE_CONFIG,
  [COMPOSITION_KV_ID]: COMPOSITION_KV,
  [GATEWAY_ISSUER_HYPERDRIVE_ID]: GATEWAY_ISSUER_HYPERDRIVE_CONFIG,
  [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
  [PARTY_REGISTRY_HYPERDRIVE_ID]: PARTY_REGISTRY_HYPERDRIVE_CONFIG,
  [PUBLIC_URL]: CATALOG_ORIGIN,
  [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
};

it('binds the Party Worker only to its request identity Hyperdrive', () => {
  const values = reader({
    [COMPOSITION_KV_ID]: COMPOSITION_KV,
    [PARTY_REGISTRY_HYPERDRIVE_ID]: PARTY_REGISTRY_HYPERDRIVE_CONFIG,
    [PUBLIC_URL]: 'https://ontos-stage-party-registry.stage.example.com',
    [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
  });
  expect(
    createCloudflareWorkerConfig(values, {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.vertical,
      hyperdrives: [PARTY_REGISTRY_REQUEST_IDENTITY.cloudflareHyperdrive],
      publicUrlVariable: PUBLIC_URL,
    }).wrangler.hyperdrive,
  ).toEqual([{ binding: 'PARTY_REGISTRY_HYPERDRIVE', id: PARTY_REGISTRY_HYPERDRIVE_CONFIG }]);
});

it('binds the Shell Worker to the shared runtime and gateway issuer Hyperdrives', () => {
  expect(
    createCloudflareWorkerConfig(reader(IDENTITY_BINDING_VALUES), {
      cpuMs: CLOUDFLARE_WORKER_CPU_MS.shell,
      hyperdrives: [SHARED_RUNTIME_IDENTITY.cloudflareHyperdrive, SHELL_GATEWAY_ISSUER_IDENTITY.cloudflareHyperdrive],
      publicUrlVariable: PUBLIC_URL,
    }).wrangler.hyperdrive,
  ).toEqual([
    { binding: 'HYPERDRIVE', id: HYPERDRIVE_CONFIG },
    { binding: 'GATEWAY_ISSUER_HYPERDRIVE', id: GATEWAY_ISSUER_HYPERDRIVE_CONFIG },
  ]);
});

it('refuses a Worker build with a duplicate binding or an identity without a Worker binding', () => {
  const values = reader(IDENTITY_BINDING_VALUES);
  expect(() =>
    createCloudflareDataPlaneBindings(values, [
      SHARED_HYPERDRIVE,
      { binding: 'HYPERDRIVE', idVariable: PARTY_REGISTRY_HYPERDRIVE_ID },
    ]),
  ).toThrow('Hyperdrive binding HYPERDRIVE is declared more than once');
  expect(() =>
    createCloudflareDataPlaneBindings(values, [PARTY_REGISTRY_WORKER_IDENTITY.cloudflareHyperdrive]),
  ).toThrow('has no Worker Hyperdrive binding');
});

it.each([
  [ASSORTMENT_HYPERDRIVE_ID, ASSORTMENT_REQUEST_IDENTITY.cloudflareHyperdrive],
  [PARTY_REGISTRY_HYPERDRIVE_ID, PARTY_REGISTRY_REQUEST_IDENTITY.cloudflareHyperdrive],
] as const)('refuses a dedicated-identity Worker build without %s even if the shared ID is set', (name, hyperdrive) => {
  expect(() =>
    createCloudflareDataPlaneBindings(
      reader({
        [COMPOSITION_KV_ID]: COMPOSITION_KV,
        [HYPERDRIVE_ID]: HYPERDRIVE_CONFIG,
        [SPICEDB_VPC_SERVICE_ID]: SPICEDB_VPC_SERVICE,
      }),
      [hyperdrive],
    ),
  ).toThrow(`${name} is required for a Cloudflare Worker build`);
});

const appRoot = path.resolve(import.meta.dirname, '../..');
const TopologyUnitSchema = Schema.Struct({ id: Schema.String, path: Schema.String });
const topology = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ shell: TopologyUnitSchema, verticals: Schema.Array(TopologyUnitSchema) })),
)(readFileSync(path.join(appRoot, 'topology/reference-topology.json'), 'utf-8'));
const WorkerDeclarationsSchema = Schema.Array(
  Schema.Struct({
    dataPlane: Schema.Struct({
      hyperdrive: Schema.Array(Schema.Struct({ binding: Schema.String, id: Schema.String })),
      kvNamespaces: Schema.Array(Schema.Struct({ binding: Schema.String, id: Schema.String })),
      vpcServices: Schema.Array(
        Schema.Struct({
          binding: Schema.String,
          serviceId: Schema.String.pipe(Schema.brand('CloudflareVpcServiceId')),
        }),
      ),
    }),
    id: Schema.String,
    infrastructureSurface: Schema.optional(
      Schema.Struct({
        actions: Schema.Array(Schema.Unknown),
        api: Schema.Record(Schema.String, Schema.Unknown),
        businessPermissions: Schema.Array(Schema.Unknown),
        resourceTypes: Schema.Array(Schema.Unknown),
      }),
    ),
  }),
);

// Inspect the real authored Cloudflare configuration, not a helper's name in source text.
// Empty data-plane declarations require no published business API, actions, permissions or resources.
it('declares each unit Worker Hyperdrive from the database identities it serves', () => {
  const units = [topology.shell, ...topology.verticals];
  const loaded = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';
        import { loadUltramodernConfig } from '@modern-js/ultramodern-app-tools';
        const declarations = [];
        for (const unit of JSON.parse(process.argv[1])) {
          const config = await loadUltramodernConfig({
            appDirectory: path.resolve(unit.path),
            command: 'build',
            env: 'production',
          });
          const worker = config.deploy.worker;
          let infrastructureSurface;
          if (worker.wrangler.hyperdrive.length === 0) {
            const exports = await import(pathToFileURL(path.resolve(unit.path, 'vertical.manifest.ts')).href);
            infrastructureSurface = Object.values(exports).find(value => value?.publicSurface)?.publicSurface;
            if (!infrastructureSurface) throw new Error(unit.id + ' has no module manifest');
          }
          declarations.push({
            dataPlane: {
              hyperdrive: worker.wrangler.hyperdrive,
              kvNamespaces: worker.wrangler.kv_namespaces,
              vpcServices: worker.vpcServices,
            },
            id: unit.id,
            infrastructureSurface,
          });
        }
        process.stdout.write(JSON.stringify(declarations));
      `,
      JSON.stringify(units),
    ],
    {
      cwd: appRoot,
      encoding: 'utf-8',
      env: {
        ...IDENTITY_BINDING_VALUES,
        ...Object.fromEntries(
          units.map(({ id }) => [
            `ULTRAMODERN_PUBLIC_URL_${id.replaceAll('-', '_').toUpperCase()}`,
            `https://${id}.example.test`,
          ]),
        ),
        MODERNJS_DEPLOY: 'cloudflare',
      },
      timeout: 30_000,
    },
  );
  const declarations = Schema.decodeUnknownSync(Schema.fromJsonString(WorkerDeclarationsSchema))(loaded);
  expect(declarations.map(({ id }) => id)).toEqual(units.map(({ id }) => id));
  for (const { dataPlane, id, infrastructureSurface } of declarations) {
    const shared = { binding: 'HYPERDRIVE', id: HYPERDRIVE_CONFIG };
    if (id === 'assortment') {
      expect(dataPlane.hyperdrive, id).toEqual([
        { binding: 'ASSORTMENT_HYPERDRIVE', id: ASSORTMENT_HYPERDRIVE_CONFIG },
      ]);
    } else if (id === 'party-registry') {
      expect(dataPlane.hyperdrive, id).toEqual([
        { binding: 'PARTY_REGISTRY_HYPERDRIVE', id: PARTY_REGISTRY_HYPERDRIVE_CONFIG },
      ]);
    } else if (id === topology.shell.id) {
      expect(dataPlane.hyperdrive, id).toEqual([
        shared,
        { binding: 'GATEWAY_ISSUER_HYPERDRIVE', id: GATEWAY_ISSUER_HYPERDRIVE_CONFIG },
      ]);
    } else if (dataPlane.hyperdrive.length === 0) {
      expect(infrastructureSurface, id).toEqual({
        actions: [],
        api: {},
        businessPermissions: [],
        resourceTypes: [],
      });
      expect(dataPlane.kvNamespaces, id).toEqual([]);
      expect(dataPlane.vpcServices, id).toEqual([]);
      continue;
    } else {
      expect(dataPlane.hyperdrive, id).toEqual([shared]);
    }
    expect(dataPlane.kvNamespaces, id).toEqual([COMPOSITION_BINDING]);
    expect(dataPlane.vpcServices, id).toEqual([{ binding: 'SPICEDB', serviceId: SPICEDB_VPC_SERVICE }]);
  }
});

// Exercise Modern's actual jiti dependency in a fresh process, outside Rstest's ESM bundler.
it('loads the canonical identity facts synchronously and every Modern configuration through jiti', () => {
  const units = [topology.shell, ...topology.verticals];
  const loaded = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { deepStrictEqual } from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import path from 'node:path';
        const require = createRequire(import.meta.url);
        const appToolsRequire = createRequire(require.resolve('@modern-js/app-tools'));
        const pluginRequire = createRequire(appToolsRequire.resolve('@modern-js/plugin'));
        const { createJiti } = pluginRequire('jiti');
        const jiti = createJiti(import.meta.url, { fsCache: false, requireCache: false, interopDefault: true });
        const facts = jiti('./packages/core-runtime/src/db/database-identity-manifest.ts');
        deepStrictEqual(facts.DATABASE_IDENTITIES.map(({ id }) => id).sort(), [
          'assortment_request',
          'assortment_worker',
          'party_registry_request',
          'party_registry_worker',
          'shared_runtime',
          'shell_gateway_issuer',
        ]);
        const units = JSON.parse(process.argv[1]);
        for (const unit of units) {
          const configuration = await jiti.import(path.resolve(unit.path, 'modern.config.ts'));
          if (!(configuration.default ?? configuration)) throw new Error('Missing Modern configuration');
          console.log(unit.id);
        }
      `,
      JSON.stringify(units),
    ],
    { cwd: appRoot, encoding: 'utf-8', timeout: 90_000 },
  );
  expect(loaded.trim().split('\n')).toEqual(units.map(({ id }) => id));
});
