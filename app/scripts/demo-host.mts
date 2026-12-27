import { createServer } from 'node:http';
import { NodeHttpServer, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Duration, Effect, Layer, Option, Redacted, Schedule, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import topology from '../topology/reference-topology.json' with { type: 'json' };
import { encodeActiveApplicationCompositionSnapshot } from './active-application-composition.mts';
import { migrateDemo, publishDemo } from './demo-database.mts';
import { demoMarketEnvironment, withoutDemoMarketSettings, worker } from './demo-market-environment.mts';
import { demoOwnerFile } from './demo-owner.mts';
import { demoHttpServer } from './demo-router.mts';
import { readOutboxWorkerHostRelease } from './generate-outbox-worker-deployment.mjs';
import { observeHostedComposition } from './hosted-composition.mts';
import {
  GATEWAY_MODULE_API_KEY_VARIABLE,
  ownerRuntimeConfiguration,
  requestServiceHoldsModuleCredential,
} from './ops/owner-runtime-configuration.mts';
import { readDevelopmentPorts } from './topology-development-ports.mjs';
import { backendTelemetryEnvironment, withoutTelemetryEnvironment } from './zerops/telemetry-environment.mts';

class DemoProcessError extends Schema.TaggedError<DemoProcessError>()('DemoProcessError', {
  code: Schema.Number,
  processName: Schema.String,
}) {}

const shell = topology.shell.id;
const privateSource = 'http://127.0.0.1:3001/active';
const settings = [
  'DATABASE_URL',
  'SPICEDB_CA_CERT',
  'SPICEDB_ENDPOINT',
  'SPICEDB_PRESHARED_KEY',
  'ONTOS_GATEWAY_ISSUER',
  'ONTOS_GATEWAY_PUBLIC_JWKS',
  'ONTOS_DOCUMENT_LINK_BASE_URL',
  'ONTOS_GUEST_SESSION_LIFETIME',
];
const ownerSettings = new Map([
  [
    shell,
    [
      'BETTER_AUTH_URL',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_TRUSTED_ORIGINS',
      'SHELL_GATEWAY_ISSUER_DATABASE_URL',
      'ONTOS_GATEWAY_PRIVATE_JWK',
      'ONTOS_GATEWAY_MODULE_BINDINGS',
      'ONTOS_STOREFRONT_TOKEN_LIMITS',
    ],
  ],
  ['assortment', ['ASSORTMENT_DATABASE_URL']],
  ['party-registry', ['PARTY_REGISTRY_DATABASE_URL']],
  [
    'pricing',
    [
      'ONTOS_PRICING_CONFIRMATION_KEY_LINEAGE_REF',
      'ONTOS_PRICING_CONFIRMATION_KEY_REF',
      'ONTOS_PRICING_CONFIRMATION_KEY_VERSION',
      'ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET',
    ],
  ],
  [
    'commerce-customer-context',
    [
      'COMMERCE_PORTAL_AUTH_EMAIL_ROUTE',
      'COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS',
      'ONTOS_COMMERCE_INVITATION_COMPANY_NAMES',
      'ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES',
      'ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS',
    ],
  ],
  [
    worker,
    [
      'PARTY_REGISTRY_WORKER_DATABASE_URL',
      'ONTOS_COMMERCE_INVITATION_COMPANY_NAMES',
      'ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES',
      'ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS',
    ],
  ],
]);
const optionalSettings = new Map([
  [shell, ['ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS', 'MODERN_PUBLIC_SITE_URL']],
  ['privacy', ['ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES']],
]);

const runtimeEnv = Effect.fn('Demo.runtimeEnv')(function* runtimeEnv(
  id: string,
  port: number,
  workerOwners: readonly string[],
) {
  const entries = yield* Effect.forEach([...settings, ...(ownerSettings.get(id) ?? [])], (key) =>
    Config.Redacted(key).pipe(Effect.map((value) => [key, Redacted.value(value)] as const)),
  );
  const optional = new Map((optionalSettings.get(id) ?? []).map((key) => [key, key]));
  const owner = ownerRuntimeConfiguration(id);
  if (owner && requestServiceHoldsModuleCredential(owner)) {
    optional.set(owner.moduleCredentialVariable, GATEWAY_MODULE_API_KEY_VARIABLE);
  }
  if (id === worker) {
    for (const ownerId of workerOwners) {
      const key = ownerRuntimeConfiguration(ownerId)?.moduleCredentialVariable;
      if (key !== undefined) {
        optional.set(key, key);
      }
    }
  }
  for (const [source, target] of optional) {
    const value = yield* Config.option(Config.Redacted(source));
    if (Option.isSome(value)) {
      entries.push([target, Redacted.value(value.value)]);
    }
  }
  const unitPort = id === shell ? topology.shell.portEnv : `VERTICAL_${id.toUpperCase().replaceAll('-', '_')}_PORT`;
  const portName = id === worker ? 'OUTBOX_WORKER_HEALTH_PORT' : unitPort;
  return {
    ...Object.fromEntries(entries),
    NODE_ENV: 'production',
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: privateSource,
    PORT: String(port),
    [portName]: String(port),
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
    ULTRAMODERN_ZEROPS_SERVICE: id,
  };
});

const program = Effect.gen(function* main() {
  const publicOrigin = yield* Config.String('ONTOS_PUBLIC_ORIGIN');
  const { host: workerHost, moduleAppIds } = yield* readOutboxWorkerHostRelease(process.cwd());
  const workerOwners = workerHost?.owners.map(({ ownerId }) => ownerId) ?? [];
  const market = yield* demoMarketEnvironment(moduleAppIds, workerOwners);
  const ports = yield* readDevelopmentPorts(process.cwd());
  const browserModules = new Set(topology.shell.verticalRefs);
  const modules = moduleAppIds.map((appId) => ({ appId, browser: browserModules.has(appId), port: ports[appId] ?? 0 }));
  const shellPort = ports[shell] ?? 0;
  const host = { modules, publicOrigin, shellPort };
  const urls = new Map([['ONTOS_SHELL_GATEWAY_BASE_URL', `http://127.0.0.1:${shellPort}/${shell}-api`]]);
  for (const { appId, port } of modules) {
    const name =
      appId === 'price-group-catalog' ? 'PRICE_GROUP_CATALOG' : `${appId.toUpperCase().replaceAll('-', '_')}_API`;
    urls.set(`ONTOS_${name}_BASE_URL`, `http://127.0.0.1:${port}/${appId}-api`);
  }
  const launch = Effect.fn('Demo.launch')(function* launch(id: string, port: number) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [id === worker ? 'worker.mjs' : 'index.js'], {
        cwd: `.zerops/runtime/${id}`,
        env: {
          ...(yield* runtimeEnv(id, port, workerOwners)),
          ...Object.fromEntries(urls),
          ...market.get(id),
          ...(yield* backendTelemetryEnvironment),
        },
        extendEnv: false,
        forceKillAfter: id === worker ? undefined : Duration.seconds(4),
        stderr: 'inherit',
        stdin: 'ignore',
        stdout: 'inherit',
      }),
    );
    return handle.exitCode.pipe(Effect.flatMap((code) => Effect.fail(new DemoProcessError({ code, processName: id }))));
  });
  yield* migrateDemo();
  const stopped = yield* Effect.forEach([...modules, { appId: shell, port: shellPort }], ({ appId, port }) =>
    launch(appId, port),
  );
  const publish = Effect.gen(function* observe() {
    const snapshot = yield* observeHostedComposition(host).pipe(
      Effect.retry({ schedule: Schedule.spaced('2 seconds'), times: 60 }),
    );
    const body = yield* encodeActiveApplicationCompositionSnapshot(snapshot);
    yield* publishDemo(snapshot);
    return { body, revision: snapshot.composition.revision };
  });
  const serve = Effect.gen(function* serveDemo() {
    let release = yield* publish;
    yield* NodeHttpServer.make(
      () =>
        createServer((request, response) => {
          if (request.method === 'GET' && request.url === '/active') {
            response.writeHead(200, { 'content-type': 'application/json' }).end(release.body);
          } else {
            response.writeHead(404).end();
          }
        }),
      { host: '127.0.0.1', port: 3001 },
    );
    yield* Effect.scoped(
      Effect.gen(function* bootstrap() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const env = {
          ...withoutDemoMarketSettings,
          ...withoutTelemetryEnvironment,
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: privateSource,
          ONTOS_STAGE_ACCOUNTS_FILE: yield* demoOwnerFile,
        };
        for (const args of [
          ['scripts/authorization-catalog-publish.mts', '--keep-superseded', '--application-live'],
          ['apps/shell-super-app/scripts/bootstrap-stage-accounts.mts'],
        ]) {
          const code = yield* spawner.exitCode(
            ChildProcess.make(process.execPath, args, {
              env,
              extendEnv: true,
              stderr: 'inherit',
              stdin: 'ignore',
              stdout: 'inherit',
            }),
          );
          if (code !== 0) {
            yield* Effect.fail(new DemoProcessError({ code, processName: args[0] ?? 'bootstrap' }));
          }
        }
      }),
    );
    const outboxStopped = yield* launch(worker, 4100);
    yield* NodeHttpServer.make(() => demoHttpServer(host, () => release.revision), { host: '0.0.0.0', port: 3000 });
    yield* Effect.logInfo('Main demo ready');
    const renew = Effect.gen(function* renewSnapshot() {
      yield* Effect.sleep(Duration.hours(12));
      release = yield* publish;
    }).pipe(Effect.forever);
    return yield* Effect.raceFirst(outboxStopped, renew);
  });
  return yield* Effect.raceFirst(serve, Effect.raceAllFirst(stopped));
});

if (import.meta.main) {
  NodeRuntime.runMain(
    program.pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
        ),
      ),
    ),
  );
}
