import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Queue, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { makeWorld, marketCatalog } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { fileURLToPath } from 'node:url';

/*
 * The confidential path of the reference Storefront Application (#1573): the application's own release guard and
 * owner fact ports, its real token provider and Storefront API client, over loopback HTTP to the production Shell token
 * endpoint, the real edge and the real owner processes of one isolated case database. The application runs as its own
 * process, the probe under `apps/storefront-reference/tests/support`, so that nothing of it is imported here.
 * Substituted: the deployment statement, the address resolution (the application's resolution is another lane's), the
 * storefront links, the disclosure gate, media delivery and the Category page, which the probe takes from test doubles.
 */

const { apiPrefix } = shellAuthenticationApiContract;

/** The profile's URLs take `http` for `localhost` only, which the world's loopback origins are. */
const local = (origin: string) => origin.replace('127.0.0.1', 'localhost');

const APPLICATION_DIRECTORY = fileURLToPath(new URL('../../../storefront-reference/', import.meta.url));
const PROBE = fileURLToPath(
  new URL('../../../storefront-reference/tests/support/confidential-path-probe.mts', import.meta.url),
);

interface Client {
  readonly principalId: string;
  readonly secret: string;
}

const PageSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      cacheControl: Schema.String,
      kind: Schema.Literal('ANSWER'),
      status: Schema.Number,
      text: Schema.String,
    }),
    Schema.Struct({
      cacheControl: Schema.String,
      kind: Schema.Literals(['RENDER', 'SELECT_MARKET']),
      wire: Schema.String,
    }),
  ]),
);
const decodePage = Schema.decodeUnknownSync(PageSchema);

/** One deployment's backend as its own process: its token cache lives as long as it does. Each `page` is one request. */
const startBackend = Effect.fn(function* startBackend(
  world: World,
  client: Client,
  stated: {
    readonly application?: { storefrontAppId: string; storefrontApplicationId: string; tenantId: string };
    readonly channel?: 'B2B' | 'B2C';
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const requests = yield* Queue.unbounded<Uint8Array>();
  const results = yield* Queue.unbounded<string>();
  const config = {
    PROBE_API_BASE_URL: `${local(world.edgeOrigin)}/commerce-storefront-api-api`,
    PROBE_CHANNEL: stated.channel ?? 'B2C',
    PROBE_CLIENT_ID: client.principalId,
    PROBE_CLIENT_SECRET: client.secret,
    PROBE_ISSUER_URL: `${local(world.shellOrigin)}${apiPrefix}/auth/oauth2/token`,
    PROBE_STOREFRONT_APP_ID: stated.application?.storefrontAppId ?? 'shop-cz',
    PROBE_STOREFRONT_APPLICATION_ID: stated.application?.storefrontApplicationId ?? world.applicationId,
    PROBE_TENANT_ID: stated.application?.tenantId ?? world.tenantA,
  };
  const child = yield* spawner.spawn(
    ChildProcess.make('node', [PROBE], {
      cwd: APPLICATION_DIRECTORY,
      env: config,
      extendEnv: true,
      stderr: 'inherit',
      stdin: Stream.fromQueue(requests),
      stdout: 'pipe',
    }),
  );
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.startsWith('PROBE ')),
    Stream.runForEach((line) => Queue.offer(results, line.slice('PROBE '.length))),
    Effect.forkScoped,
  );
  const page = Effect.gen(function* onePage() {
    yield* Queue.offer(requests, new TextEncoder().encode('page\n'));
    return decodePage(yield* Queue.take(results));
  });
  return { page };
});

type Backend = Effect.Success<ReturnType<typeof startBackend>>;

/** What a visitor is told: the refusal's status and body, and nothing of the owner's words or of Tenant A. */
const refusedAs = Effect.fn(function* refusedAs(world: World, backend: Backend, status: number) {
  const decision = yield* backend.page;
  expect(decision).toMatchObject({ cacheControl: 'no-store', kind: 'ANSWER', status });
  const text = decision.kind === 'ANSWER' ? decision.text : '';
  expect(text).not.toContain(world.marketId);
  expect(text).not.toContain(world.companyA);
});

const rendersTheFirstVisit = Effect.fn(function* rendersTheFirstVisit(world: World) {
  const backend = yield* startBackend(world, world.storefront);
  // The probe's request carries no cookie and no session: a first visit is not refused for lacking either.
  const decision = yield* backend.page;
  expect(decision).toMatchObject({ cacheControl: 'no-store', kind: 'RENDER' });
  if (decision.kind === 'RENDER') {
    expect(decision.wire).toContain(world.marketId);
    expect(decision.wire).not.toContain(world.storefront.secret);
    expect(decision.wire).not.toMatch(/Bearer|Basic /u);
  }
  return backend;
});

const refusesOtherApplications = Effect.fn(function* refusesOtherApplications(world: World) {
  const channel = yield* startBackend(world, world.storefront, { channel: 'B2B' });
  yield* refusedAs(world, channel, 503);
  const sameTenantOtherApp = yield* startBackend(world, world.unregistered, {
    application: {
      storefrontAppId: 'shop-other',
      storefrontApplicationId: world.applicationId,
      tenantId: world.tenantA,
    },
  });
  yield* refusedAs(world, sameTenantOtherApp, 503);
  const otherTenant = yield* startBackend(world, world.foreignStorefront, {
    application: {
      storefrontAppId: 'shop-cz',
      storefrontApplicationId: world.applicationId,
      tenantId: world.foreignStorefront.tenantId,
    },
  });
  yield* refusedAs(world, otherTenant, 503);
});

const failsClosed = Effect.fn(function* failsClosed(world: World, backend: Backend) {
  const enabled = (value: boolean) =>
    world.sql(`update auth.apikey set enabled = ${value} where id = '${world.storefront.providerKeyId}'`);
  // The backend holds an unexpired token: a revoked client is refused on the very next page.
  yield* enabled(false);
  yield* refusedAs(world, backend, 503);
  yield* enabled(true);
  // The refusal was the client's state and nothing permanent: a backend started now is answered again.
  const restarted = yield* startBackend(world, world.storefront);
  expect((yield* restarted.page).kind).toBe('RENDER');
  yield* world.processes.get(marketCatalog)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
  yield* refusedAs(world, backend, 503);
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'the confidential path of the reference storefront',
  (suite) => {
    suite.effect(
      'guard -> token provider -> Shell token endpoint -> edge -> owners; other applications, a revoked client and an owner outage fail closed',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* composedConfidentialPath() {
              const world = yield* makeWorld(accessCase, {
                makeAuthDatabase,
                makeAuthenticationServiceDouble,
                makeCompositionSnapshot,
                makeExternalIdentityProviderDeployment,
                makeGatewayIssuerLayer,
                makeInstalledModuleCatalogLoader,
                makeShellAuthenticationApiRuntime,
              });
              const backend = yield* rendersTheFirstVisit(world);
              yield* refusesOtherApplications(world);
              // The last step stops an owner process for good.
              yield* failsClosed(world, backend);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      600_000,
    );
  },
);
