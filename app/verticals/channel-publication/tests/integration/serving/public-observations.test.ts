import { NodeCrypto, NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Layer, Option } from 'effect';
import { Digest, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { PublicKeyPort, PublicKeyPortLive, PUBLIC_KEY_SECRET_VARIABLE } from '../../../src/operations/public-key.ts';
import { PUBLIC_BASE_URL_VARIABLE } from '../../../src/serving/public-address.ts';
import { PublicPathProbeHttp } from '../../../src/serving/public-path-probe.ts';
import { StorefrontRouteProbeRelay } from '../../../src/serving/storefront-relay.ts';
import { makeLifecycleWorld, publishSitemap } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { makePublicDocumentsRuntime, servingLayer } from '../../support/public-documents-harness.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { originOf, reaching, storefrontOf } from '../../support/storefront-relay.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What the withdrawal proof observes over public addresses (#1737), and every way it must observe nothing: a deployment
 * without its secret or base URL, a base URL that is not this database, and a Storefront Application that states no
 * relay of this publication.
 */

const SECRET = 'observation-test-secret-of-at-least-32-bytes';
const publicKeyMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/** A deployment that states exactly these values. */
const stating = (values: Readonly<Record<string, string>>) => ConfigProvider.layer(ConfigProvider.fromUnknown(values));

/** A reference a deployment never replaced with its value. */
const unresolved = (name: string) => ['$', '{', name, '}'].join('');

/** The public route of one database, on a real socket of its own. */
const servedOver = Effect.fnUntraced(function* servedOver(world: LifecycleWorld) {
  const runtime = makePublicDocumentsRuntime(servingLayer(world.runtime));
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => runtime.createHandler()),
    (created) => Effect.promise(async () => await created.dispose()),
  );
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    Effect.gen(function* forward() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      return HttpServerResponse.fromWeb(yield* Effect.promise(async () => await web.handler(request)));
    }),
  );
  return originOf(server);
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication public observations',
  (suite) => {
    suite.effect(
      'proves a withdrawn address only from the answer of this database and the relay of this publication (#1737)',
      () =>
        Effect.gen(function* verifyObservations() {
          const world = yield* makeLifecycleWorld;
          // Another environment: its own database, so it holds nothing of this publication and answers not found.
          const elsewhere = yield* makeLifecycleWorld;
          const tenantId = yield* uuid;
          const targetId = yield* uuid;
          const applicationId = yield* uuid;
          const keys = Context.get(
            yield* Layer.build(
              PublicKeyPortLive.pipe(
                Layer.provide(publicKeyMac),
                Layer.provide(stating({ [PUBLIC_KEY_SECRET_VARIABLE]: SECRET })),
              ),
            ),
            PublicKeyPort,
          );
          const key = yield* Effect.fromOption(yield* keys.keyFor(tenantId, targetId));
          const target = yield* world.seedTarget('SITEMAP', tenantId, { applicationId, publicKey: key, targetId });
          yield* publishSitemap(world, target);
          yield* world.inTenant(tenantId, (transaction) =>
            world.services(transaction).withdrawal.record({ epoch: 1, targetId }),
          );
          const ownOrigin = yield* servedOver(world);
          const otherOrigin = yield* servedOver(elsewhere);
          const host = `${targetId}.obchod.cz`;
          const relayOf = (statedKey: Option.Option<string>) =>
            storefrontOf({
              appId: 'shop-cz',
              applicationId,
              documentUrl: `${ownOrigin}/channel-publication/public/${key}`,
              host,
              statedKey,
            });
          const noRelay = yield* relayOf(Option.none());
          const relayOfAnother = yield* relayOf(Option.some(`${key.slice(1)}A`));
          const ownRelay = yield* relayOf(Option.some(key));

          /** One confirmation by a deployment that states exactly this; the probes are built from it each time. */
          const confirmed = Effect.fnUntraced(function* confirmed(stated: {
            readonly base: string;
            readonly secret: string;
            readonly storefront: string;
          }) {
            const inputs = yield* Layer.build(
              Layer.mergeAll(
                PublicPathProbeHttp.pipe(Layer.provide(publicKeyMac)),
                StorefrontRouteProbeRelay,
                Digest.layerWebCrypto,
                Layer.succeed(FetchHttpClient.Fetch, reaching(host, stated.storefront)),
              ).pipe(
                Layer.provide(
                  stating({
                    [PUBLIC_BASE_URL_VARIABLE]: stated.base,
                    [PUBLIC_KEY_SECRET_VARIABLE]: stated.secret,
                  }),
                ),
              ),
            );
            return yield* world
              .inTenant(tenantId, (transaction) =>
                world.services(transaction).withdrawal.confirm({ epoch: 1, targetId }),
              )
              .pipe(Effect.provideContext(inputs));
          }, Effect.scoped);
          const unproven = { RESPONSE_CACHE: 'UNVERIFIED', STOREFRONT_ROUTE: 'UNVERIFIED' } as const;
          const nothing: readonly { readonly base: string; readonly secret: string; readonly storefront: string }[] = [
            // No secret, a secret too short, a secret never resolved, and one that derives another address.
            { base: ownOrigin, secret: '', storefront: noRelay },
            { base: ownOrigin, secret: 'short', storefront: relayOfAnother },
            { base: ownOrigin, secret: unresolved(PUBLIC_KEY_SECRET_VARIABLE), storefront: noRelay },
            { base: ownOrigin, secret: `another-${SECRET}`, storefront: relayOfAnother },
            // No base URL, one never resolved, and one of another environment that answers the same not found.
            { base: '', secret: SECRET, storefront: noRelay },
            { base: unresolved('CHANNEL_PUBLICATION_PUBLIC_BASE_URL'), secret: SECRET, storefront: relayOfAnother },
            { base: otherOrigin, secret: SECRET, storefront: noRelay },
          ];
          for (const stated of nothing) {
            expect(yield* confirmed(stated), JSON.stringify(stated)).toMatchObject({ effects: unproven });
          }
          expect(yield* confirmed({ base: ownOrigin, secret: SECRET, storefront: ownRelay })).toMatchObject({
            effects: { RESPONSE_CACHE: 'PROVEN_STOPPED', STOREFRONT_ROUTE: 'PROVEN_STOPPED' },
            state: 'COMPLETE',
          });
        }),
      120_000,
    );
  },
);
