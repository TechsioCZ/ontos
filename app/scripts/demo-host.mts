import { createServer } from 'node:http';
import { NodeHttpServer, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Duration, Effect, Layer, Redacted, Schedule } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import topology from '../topology/reference-topology.json' with { type: 'json' };
import { encodeActiveApplicationCompositionSnapshot } from './active-application-composition.mts';
import { migrateDemo, publishDemo } from './demo-database.mts';
import { demoOwnerFile } from './demo-owner.mts';
import { demoHttpServer } from './demo-router.mts';
import { readOutboxWorkerReleaseMembership } from './generate-outbox-worker-deployment.mjs';
import { observeHostedComposition } from './hosted-composition.mts';
import { readDevelopmentPorts } from './topology-development-ports.mjs';

const shell = topology.shell.id;
const worker = 'outbox-worker-host';
const privateSource = 'http://127.0.0.1:3001/active';
const settings = [
  'DATABASE_URL',
  'SPICEDB_CA_CERT',
  'SPICEDB_ENDPOINT',
  'SPICEDB_PRESHARED_KEY',
  'ONTOS_GATEWAY_ISSUER',
  'ONTOS_GATEWAY_PUBLIC_JWKS',
  'ONTOS_DOCUMENT_LINK_BASE_URL',
  'ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES',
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
      'ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS',
      'MODERN_PUBLIC_SITE_URL',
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
const runtimeEnv = Effect.fn('Demo.runtimeEnv')(function* runtimeEnv(
  id: string,
  port: number,
  urls: Record<string, string>,
) {
  const entries = yield* Effect.forEach([...settings, ...(ownerSettings.get(id) ?? [])], (key) =>
    Config.Redacted(key).pipe(Effect.map((value) => [key, Redacted.value(value)] as const)),
  );
  const unitPort = id === shell ? topology.shell.portEnv : `VERTICAL_${id.toUpperCase().replaceAll('-', '_')}_PORT`;
  const portName = id === worker ? 'OUTBOX_WORKER_HEALTH_PORT' : unitPort;
  return {
    ...Object.fromEntries(entries),
    ...urls,
    NODE_ENV: 'production',
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: privateSource,
    PORT: String(port),
    [portName]: String(port),
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
    ULTRAMODERN_ZEROPS_SERVICE: id,
  };
});

const start = Effect.fn('Demo.start')(function* start(id: string, port: number, urls: Record<string, string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [id === worker ? 'worker.mjs' : 'index.js'], {
      cwd: `.zerops/runtime/${id}`,
      env: yield* runtimeEnv(id, port, urls),
      extendEnv: false,
      stderr: 'inherit',
      stdin: 'ignore',
      stdout: 'inherit',
    }),
  );
  return handle.exitCode.pipe(Effect.flatMap((code) => Effect.fail(new Error(`${id} exited with ${String(code)}`))));
});

const program = Effect.gen(function* main() {
  const publicOrigin = yield* Config.String('ONTOS_PUBLIC_ORIGIN');
  const { moduleAppIds } = yield* readOutboxWorkerReleaseMembership(process.cwd());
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
  yield* migrateDemo();
  const stopped = yield* Effect.forEach([...modules, { appId: shell, port: shellPort }], ({ appId, port }) =>
    start(appId, port, Object.fromEntries(urls)),
  );
  const publish = Effect.gen(function* observe() {
    const snapshot = yield* observeHostedComposition(host).pipe(
      Effect.retry({ schedule: Schedule.spaced('2 seconds'), times: 60 }),
    );
    const body = yield* encodeActiveApplicationCompositionSnapshot(snapshot);
    yield* publishDemo(snapshot);
    return body;
  });
  const serve = Effect.gen(function* serveDemo() {
    let body = yield* publish;
    yield* NodeHttpServer.make(
      () =>
        createServer((request, response) => {
          if (request.method === 'GET' && request.url === '/active') {
            response.writeHead(200, { 'content-type': 'application/json' }).end(body);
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
            yield* Effect.fail(new Error(`${args[0]} failed`));
          }
        }
      }),
    );
    const outboxStopped = yield* start(worker, 4100, Object.fromEntries(urls));
    yield* NodeHttpServer.make(() => demoHttpServer(host), { host: '0.0.0.0', port: 3000 });
    yield* Effect.logInfo('Main demo ready');
    const renew = Effect.gen(function* renewSnapshot() {
      yield* Effect.sleep(Duration.hours(12));
      body = yield* publish;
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
