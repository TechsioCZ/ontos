import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Layer, Option } from 'effect';
import { Digest, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
  SitePathPrefixSchema,
  SiteHostSchema,
  StorefrontApplicationUuidSchema,
  StorefrontAppIdSchema,
} from '../../../src/domain/identifiers.ts';
import { PublicKeyPort, PublicKeyPortLive, PUBLIC_KEY_SECRET_VARIABLE } from '../../../src/operations/public-key.ts';
import { SitemapLocationPortRelay } from '../../../src/serving/storefront-relay.ts';
import { SitemapLocationPort } from '../../../src/sitemap/location.ts';
import { reaching, storefrontOf } from '../../support/storefront-relay.fixture.ts';

/*
 * The part directory of a sitemap is the one the Storefront Application states it relays this publication in (#1728).
 */

const publicKeyMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
const stated = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ [PUBLIC_KEY_SECRET_VARIABLE]: 'relay-test-secret-of-at-least-32-bytes' }),
);
const host = 'shop.obchod.cz';
const application = {
  storefrontAppId: StorefrontAppIdSchema.make('shop-cz'),
  storefrontApplicationId: StorefrontApplicationUuidSchema.make('0197a000-0000-7000-8000-000000000001'),
};
const siteArea = { host: SiteHostSchema.make(host), pathPrefix: SitePathPrefixSchema.make('/') };
const publication = {
  targetId: PublicationTargetIdSchema.make('0197a000-0000-7000-8000-000000000002'),
  tenantId: PublicationTenantIdSchema.make('0197a000-0000-7000-8000-000000000003'),
};

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Channel Publication sitemap relay', (suite) => {
  suite.effect('gives no part directory from a relay of another publication of the scope (#1728)', () =>
    Effect.scoped(
      Effect.gen(function* verifyRelayOfThePublication() {
        const keys = Context.get(
          yield* Layer.build(PublicKeyPortLive.pipe(Layer.provide(publicKeyMac), Layer.provide(stated))),
          PublicKeyPort,
        );
        const key = yield* Effect.fromOption(yield* keys.keyFor(publication.tenantId, publication.targetId));
        const location = Context.get(
          yield* Layer.build(
            SitemapLocationPortRelay.pipe(
              Layer.provide(Layer.merge(publicKeyMac, Digest.layerWebCrypto)),
              Layer.provide(stated),
            ),
          ),
          SitemapLocationPort,
        );
        const partBaseBehind = Effect.fnUntraced(function* partBaseBehind(statedKey: string) {
          const storefront = yield* storefrontOf({
            appId: application.storefrontAppId,
            applicationId: application.storefrontApplicationId,
            documentUrl: 'http://127.0.0.1:0/unasked',
            host,
            statedKey: Option.some(statedKey),
          });
          return yield* location
            .publicPartBase(application, siteArea, publication)
            .pipe(Effect.provideService(FetchHttpClient.Fetch, reaching(host, storefront)));
        });

        expect(yield* partBaseBehind(key)).toMatchObject({ value: `https://${host}/` });
        expect(yield* partBaseBehind(`${key.slice(1)}A`)).toMatchObject({ reason: 'OWNER_CONFLICT' });
      }),
    ).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
