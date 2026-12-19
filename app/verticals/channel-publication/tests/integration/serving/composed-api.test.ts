import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Option, Redacted } from 'effect';
import { Digest, Mac, SecureRandom } from 'effect/crypto';
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it, rs } from 'effect-rstest';

import { makeChannelPublicationApiRuntime } from '../../../api/index.ts';
import {
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
  SitePathPrefixSchema,
  SiteHostSchema,
  StorefrontApplicationUuidSchema,
  StorefrontAppIdSchema,
} from '../../../src/domain/identifiers.ts';
import { PublicKeyPort, PublicKeyPortLive, PUBLIC_KEY_SECRET_VARIABLE } from '../../../src/operations/public-key.ts';
import { ownerReadsWorkload } from '../../../src/owners/workload.ts';
import { RESTORE_HOLD_VARIABLE } from '../../../src/refresh/restore-hold.ts';
import { channelPublicationSystemWorkloads } from '../../../src/refresh/system-workloads.ts';
import { PUBLIC_BASE_URL_VARIABLE } from '../../../src/serving/public-address.ts';
import { PublicPathProbeHttp } from '../../../src/serving/public-path-probe.ts';
import { SitemapLocationPortRelay, StorefrontRouteProbeRelay } from '../../../src/serving/storefront-relay.ts';
import { SitemapLocationPort } from '../../../src/sitemap/location.ts';
import { lifecycleWorldOver, partText, publishSitemap } from '../../support/lifecycle-world.fixture.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import { schemaWorldOver, uuid } from '../../support/schema-world.fixture.ts';
import { originOf, reaching, storefrontOf } from '../../support/storefront-relay.fixture.ts';
import { holdText } from '../../support/restore-hold.fixture.ts';

/*
 * The composed production API of this unit, as a channel and a Storefront Application reach it over real HTTP (#1736,
 * #1737, #1728): the anonymous routes, the deployment's key derivation and restore hold, Core's module state, and what
 * the withdrawal proof observes over public addresses. The storefront is a stand-in that keeps the relay contract; no
 * deployment imports another.
 */
const publicKeyMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
const SECRET = 'composed-test-secret-of-at-least-32-bytes';
const BASE = '/channel-publication/public';
const APP_ID = 'shop-cz';

const databaseClient = Effect.fnUntraced(function* databaseClient(url: string) {
  const context = yield* Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provide(Reactivity.layer)));
  return Context.get(context, PgClient.PgClient);
});

/** A freshly built API host that reads the given restore hold when it boots, and its answer to one request. */
const askedUnderHold = (hold: string, request: Request) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      rs.stubEnv(RESTORE_HOLD_VARIABLE, hold);
      return makeChannelPublicationApiRuntime().createHandler();
    }),
    (host) => Effect.promise(async () => await host.handler(request)),
    (host) => Effect.promise(async () => await host.dispose()),
  ).pipe(Effect.map((response) => [response.status, response.headers.get('cache-control')]));

it.layer(Layer.merge(NodeCrypto.layer, NodeServices.layer), { excludeTestServices: true })(
  'Channel Publication composed public API',
  (suite) => {
    suite.effect(
      'serves, holds and withdraws a published sitemap over the composed production API',
      () =>
        Effect.scoped(
          Effect.gen(function* composed() {
            rs.stubEnv(PUBLIC_KEY_SECRET_VARIABLE, SECRET);
            // Listening before anything reads configuration: the deployment states this address as its own public one.
            const api = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
            const apiOrigin = originOf(api);
            rs.stubEnv(PUBLIC_BASE_URL_VARIABLE, apiOrigin);
            const mounted = yield* mountChannelPublication(makeChannelPublicationApiRuntime);
            yield* api.serve(
              Effect.gen(function* forward() {
                const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
                return HttpServerResponse.fromWeb(yield* Effect.promise(async () => await mounted.handler(request)));
              }),
            );
            const client = HttpClient.mapRequest(
              Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient),
              HttpClientRequest.prependUrl(apiOrigin),
            );

            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const world = yield* lifecycleWorldOver(
              schemaWorldOver({
                admin: mounted.administrator,
                adminUrl: connections.admin.connectionString,
                name: '',
                runtime: yield* databaseClient(connections.runtime.connectionString),
                runtimeUrl: connections.runtime.connectionString,
              }),
            );

            const { tenantId } = yield* mounted.newTenant;
            // A document is served only while the identities that keep it current hold their bindings (#1738).
            const identities = [
              { jobKey: ownerReadsWorkload, kind: 'integration' },
              ...channelPublicationSystemWorkloads.map(({ jobKey }) => ({ jobKey, kind: 'system' })),
            ];
            for (const { jobKey, kind } of identities) {
              const principalId = yield* uuid;
              yield* mounted.administrator`INSERT INTO core.principals
                (principal_id, tenant_id, kind, display_name, status, system_workload_key)
                VALUES (${principalId}, ${tenantId}, ${kind}, ${jobKey}, 'active', ${kind === 'system' ? jobKey : null})`;
              yield* mounted.administrator`INSERT INTO core.access_workload_bindings
                (binding_id, incarnation, principal_id, tenant_id, status, workload_key)
                VALUES (${yield* uuid}, ${yield* uuid}, ${principalId}, ${tenantId}, 'active', ${jobKey})`;
            }
            const targetId = yield* uuid;
            const applicationId = yield* uuid;
            const keys = Context.get(
              yield* Layer.build(PublicKeyPortLive.pipe(Layer.provide(publicKeyMac))),
              PublicKeyPort,
            );
            const derived = yield* keys.keyFor(tenantId, targetId);
            const key = yield* Effect.fromOption(derived);
            expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/u);
            const target = yield* world.seedTarget('SITEMAP', tenantId, { applicationId, publicKey: key, targetId });
            const host = `${targetId}.obchod.cz`;

            const get = Effect.fnUntraced(function* get(path: string, headers: Record<string, string> = {}) {
              const response = yield* client.get(path, { headers });
              return { body: yield* response.text, headers: response.headers, status: response.status };
            });
            const address = `${BASE}/${key}`;
            const notIssued = yield* get(address);
            expect([notIssued.status, notIssued.headers['cache-control']]).toEqual([503, 'no-store']);

            yield* publishSitemap(world, target, {
              parts: [{ name: 'sitemap-part-1.xml', text: partText(target, 'p') }],
            });
            const published = yield* get(address);
            expect([published.status, published.headers['cache-control']]).toEqual([200, 'no-cache']);
            expect(published.body).toContain('sitemap-part-1.xml');
            const tag = published.headers['etag'] ?? '';
            expect((yield* get(address, { 'if-none-match': tag })).status).toBe(304);
            expect((yield* get(`${address}/parts/sitemap-part-1.xml`)).body).toBe(partText(target, 'p'));
            expect((yield* client.post(address)).status).toBe(405);
            for (const path of [`${BASE}/${'z'.repeat(43)}`, `${BASE}/${'z'.repeat(300)}`]) {
              const unknown = yield* get(path);
              expect([unknown.status, unknown.headers['cache-control']], path).toEqual([404, 'no-store']);
            }

            // Core's module state of the Tenant holds the document, and releases it again.
            yield* mounted.setModuleState(tenantId, 'inactive');
            expect((yield* get(address, { 'if-none-match': tag })).status).toBe(503);
            yield* mounted.setModuleState(tenantId, 'active');
            expect((yield* get(address)).status).toBe(200);
            // The restore hold is read from the deployment's environment when a host boots: a host that states it
            // serves nothing of the Tenant, one whose key cannot be read exactly serves nothing of anybody, and a lifted
            // entry serves again. The host that was already running is unchanged.
            const askedOf = (hold: string) =>
              askedUnderHold(hold, new Request(`${apiOrigin}${address}`, { headers: { 'if-none-match': tag } }));
            expect(yield* askedOf(holdText(tenantId))).toEqual([503, 'no-store']);
            expect(yield* askedOf('[{"tenantId":"*"}]')).toEqual([503, 'no-store']);
            expect(yield* askedOf('not json')).toEqual([503, 'no-store']);
            expect(yield* askedOf(`[{"tenantId":"${tenantId}","reconciliationRef":"CHG-2201"}]`)).toEqual([
              304,
              'no-cache',
            ]);
            expect((yield* get(address)).status).toBe(200);

            // The part directory is the one the application states for this site scope.
            const storefront = yield* storefrontOf({
              appId: APP_ID,
              applicationId,
              documentUrl: `${apiOrigin}${address}`,
              host,
              statedKey: Option.some(key),
            });
            const location = Context.get(
              yield* Layer.build(
                SitemapLocationPortRelay.pipe(Layer.provide(Layer.merge(publicKeyMac, Digest.layerWebCrypto))),
              ),
              SitemapLocationPort,
            );
            const throughStorefront = reaching(host, storefront);
            const application = {
              storefrontAppId: StorefrontAppIdSchema.make(APP_ID),
              storefrontApplicationId: StorefrontApplicationUuidSchema.make(applicationId),
            };
            const siteArea = { host: SiteHostSchema.make(host), pathPrefix: SitePathPrefixSchema.make('/') };
            const publication = {
              targetId: PublicationTargetIdSchema.make(targetId),
              tenantId: PublicationTenantIdSchema.make(tenantId),
            };
            const partBaseOf = (asking: Parameters<typeof location.publicPartBase>[0], asked = publication) =>
              location
                .publicPartBase(asking, siteArea, asked)
                .pipe(Effect.provideService(FetchHttpClient.Fetch, throughStorefront));
            expect(yield* partBaseOf(application)).toMatchObject({ value: `https://${host}/` });
            const another = {
              ...application,
              storefrontApplicationId: StorefrontApplicationUuidSchema.make(yield* uuid),
            };
            expect(yield* partBaseOf(another)).toMatchObject({ reason: 'OWNER_CONFLICT' });
            // The relay passes one document: the parts of another publication of the scope are not served there.
            const otherPublication = { ...publication, targetId: PublicationTargetIdSchema.make(yield* uuid) };
            expect(yield* partBaseOf(application, otherPublication)).toMatchObject({ reason: 'OWNER_CONFLICT' });

            yield* world.inTenant(tenantId, (transaction) =>
              world.services(transaction).withdrawal.record({ epoch: 1, targetId }),
            );
            const gone = yield* get(address, { 'if-none-match': tag });
            expect([gone.status, gone.headers['cache-control']]).toEqual([404, 'no-store']);
            const confirmation = yield* world
              .inTenant(tenantId, (transaction) =>
                world.services(transaction).withdrawal.confirm({ epoch: 1, targetId }),
              )
              .pipe(
                Effect.provide(
                  Layer.mergeAll(
                    PublicPathProbeHttp.pipe(Layer.provide(publicKeyMac)),
                    StorefrontRouteProbeRelay,
                    Digest.layerWebCrypto,
                    Layer.succeed(FetchHttpClient.Fetch, throughStorefront),
                  ),
                ),
              );
            expect(confirmation).toMatchObject({
              effects: {
                ORIGIN: 'PROVEN_STOPPED',
                PART_URLS: 'PROVEN_STOPPED',
                RESPONSE_CACHE: 'PROVEN_STOPPED',
                STOREFRONT_ROUTE: 'PROVEN_STOPPED',
              },
              state: 'COMPLETE',
            });
          }),
        ),
      120_000,
    );
  },
);
