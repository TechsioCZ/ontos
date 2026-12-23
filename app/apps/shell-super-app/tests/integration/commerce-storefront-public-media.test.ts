import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { ConfigProvider, Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { StorefrontContentSchema } from '../../../../packages/commerce-storefront-api-contracts/src/product-content.ts';
import {
  GrantPublicUseResultSchema,
  PUBLIC_MEDIA_PATH_PREFIX,
  RevokePublicUseResultSchema,
} from '../../../../packages/core-runtime/src/media/public-use-contract.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  ContentSchema,
  answered,
  language,
  paragraph,
  productRef,
  publishFor,
  publishVariant,
  staffWriter,
  writerCapabilities,
} from '../support/commerce-storefront-content.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  makeWorld,
  seedMarket,
  seedStorefront,
  send,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';

/*
 * Images of published Content through the Storefront API (#2293): which public id each Storefront Application is
 * answered while Core's public-use grants change. The real Shell, the edge, Content, Storefront Registry, Assortment,
 * Catalog, PostgreSQL and SpiceDB; every grant and revocation is Core's own Action over the Shell's route, decided by
 * the real access gate, and every Content is written by Content's own Actions.
 *
 * Substituted: the staff sign-in of the grant and revoke requests (the Shell's session source answers the seeded
 * staff person), and the Media Asset rows, written by the administrator as ready images with no stored object. The
 * bytes, MIME type and digest behind a public id are proven by the Content acceptance suite against an object store,
 * and that another Tenant's ref is treated like a missing one by Core's unit test `core-media-identity.test.ts`.
 * An address Core Media knows therefore answers 503 here (the recorded object's provider is not this host's store),
 * and an unknown or revoked one 404.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const SECOND_APP = 'shop-eu';
const USE = 'gallery';

type Text = typeof StorefrontContentSchema.Type;
type Blocks = Text['blocks'];

const assetRef = (world: World, resourceId: string) => ({
  moduleId: 'core.media',
  resourceId,
  resourceType: 'core.media.asset',
  tenantId: world.tenantA,
});
type AssetRef = ReturnType<typeof assetRef>;

/** A ready raster image of Tenant A, as an upload would have left it. No byte of it is stored. */
const readyImage = Effect.fn(function* readyImage(world: World) {
  const resourceId = yield* uuid;
  yield* world.sql(
    `insert into core.media_assets (media_asset_id, tenant_id, ingestion_source, storage_provider, storage_key,
       display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
     values ('${resourceId}', '${world.tenantA}', 'integration', 'no-object-stored', '${resourceId}', 'photo',
       'image/png', 1, '${'0'.repeat(64)}', now(), 'ready')`,
  );
  return assetRef(world, resourceId);
});

const image = (blockId: string, ref: AssetRef, dataBlockId?: string) => {
  const placement = { alt: blockId, assetRef: ref, blockId, type: 'mediaPlacement' };
  return dataBlockId === undefined ? placement : { ...placement, dataBlockId };
};

/** Every media placement of the answer, those inside a named block included, with the public id it carries. */
const publicIdsOf = (blocks: Blocks): Record<string, string | null> =>
  Object.fromEntries(
    blocks.flatMap((block): [string, string | null][] => {
      if (block.type === 'mediaPlacement') {
        return [[block.blockId, block.publicId ?? null]];
      }
      return block.type === 'blockReference' && block.content.status === 'PUBLISHED'
        ? Object.entries(publicIdsOf(block.content.blocks))
        : [];
    }),
  );

const forApplication = (mediaAssetRef: AssetRef, storefrontApplicationId: string | undefined) =>
  storefrontApplicationId === undefined ? { mediaAssetRef } : { mediaAssetRef, storefrontApplicationId };

/** `shown` places the image beside a product the storefront shows, `named` inside the placed named block. */
const everywhere = (publicId: string | null) => ({ named: publicId, plain: publicId, shown: publicId });

const readsPublicMedia = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* publicMedia() {
      const scope = yield* accessCase.scopeFor('member');
      const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(scope);
      // The one substitute of the grant route: who the staff session is. What that person may do is the engine's answer.
      const signedInStaff = () =>
        makeAuthenticationServiceDouble({
          resolveTenantContext: () =>
            Effect.succeed({
              identity: {
                displayName: 'Media publisher',
                email: 'publisher@example.test',
                principalId: principal.principalId,
                tenantId: principal.tenantId,
              },
              principal,
              setCookieHeaders: [],
              state: 'authenticated' as const,
            }),
        });
      const [companyA = ''] = accessCase.companies;
      // The Shell's Action runtime reads the active composition from its configured URL: the world's own snapshot.
      let composition = '';
      const compositionServer = yield* startNativeHttpServer(
        async () => new Response(composition, { headers: { 'content-type': 'application/json' } }),
      );
      const configured = yield* ConfigProvider.ConfigProvider;
      const world = yield* makeWorld(
        accessCase,
        {
          makeAuthDatabase,
          makeAuthenticationServiceDouble: signedInStaff,
          makeCompositionSnapshot,
          makeExternalIdentityProviderDeployment,
          makeGatewayIssuerLayer,
          makeInstalledModuleCatalogLoader,
          makeShellAuthenticationApiRuntime,
        },
        {
          additionalStorefronts: [{ sellingLegalEntityIds: [companyA], storefrontAppId: SECOND_APP }],
          content: true,
          routeDeadlineMillis: 60_000,
        },
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${compositionServer.origin}/composition`,
          }).pipe(ConfigProvider.orElse(configured)),
        ),
      );
      composition = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
        world.snapshot,
      );
      const second = world.additionalStorefronts.at(0);
      if (second === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'The world has no second storefront' });
      }
      const applicationA = world.applicationId;
      const applicationB = yield* seedStorefront(world.accessCase, {
        allowedChannels: '["B2C"]',
        appId: SECOND_APP,
        client: second,
        tenantId: world.tenantA,
      });
      const [shown, hidden] = yield* seedCatalogProducts(accessCase, { count: 2, tenantId: world.tenantA });
      if (shown === undefined || hidden === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce two Products' });
      }
      // Each application has its own Market; both show the one product and withhold the other.
      const marketB = yield* seedMarket(accessCase, {
        appId: SECOND_APP,
        businessCode: 'D24_EU',
        sellingLegalEntityId: world.companyA,
        tenantId: world.tenantA,
      });
      for (const [storefrontApplicationId, marketId] of [
        [applicationA, world.marketId],
        [applicationB, marketB],
      ] as const) {
        const bind = yield* assortmentPolicyOf(accessCase, {
          legalEntityId: world.companyA,
          marketId,
          storefrontApplicationId,
          tenantId: world.tenantA,
        });
        yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
        yield* bind({ effect: 'DENY', selector: { productId: hidden.productId } }).pipe(Effect.orDie);
      }

      const { secret } = yield* world.bindKey(principal.principalId, world.tenantA);
      yield* accessCase.assignRole({
        capabilityKeys: [...writerCapabilities, 'core.media.public-use.grant', 'core.media.public-use.revoke'],
        persona: 'member',
      });
      const act = staffWriter(world, secret);

      const photo = yield* readyImage(world);
      const gated = yield* readyImage(world);
      const block = yield* publishVariant(
        act,
        { kind: 'NAMED_BLOCK' },
        { blocks: [image('named', photo)], title: 'Galerie v bloku' },
      );
      yield* publishFor(
        act,
        { useKey: USE },
        {
          blocks: [
            paragraph('intro', 'Naše obrázky'),
            { ...paragraph('about-shown', 'Police A.'), subjects: [productRef(world, shown.productId)] },
            { ...paragraph('about-hidden', 'Skrytá police B.'), subjects: [productRef(world, hidden.productId)] },
            image('plain', photo),
            image('shown', photo, 'about-shown'),
            image('hidden', gated, 'about-hidden'),
            {
              blockId: 'slot',
              blockVariantRef: {
                moduleId: 'commerce.content',
                resourceId: block.variantId,
                resourceType: 'commerce.content.content-variant',
                tenantId: world.tenantA,
              },
              type: 'blockReference',
            },
          ],
          title: 'Galerie',
        },
      );

      /** One staff request of a Core Action over the Shell's route. */
      const coreAction = Effect.fn(function* coreAction<Value, Encoded>(
        action: string,
        body: Schema.JsonObject,
        result: Schema.Codec<Value, Encoded>,
      ) {
        const answer = yield* send(`${world.shellOrigin}${apiPrefix}/core/actions/${action}`, {
          body: JSON.stringify(body),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': yield* uuid,
            'x-correlation-id': storefrontCorrelationId,
          },
          method: 'POST',
        });
        return yield* answered(world, answer, Schema.fromJsonString(Schema.toEncoded(result)));
      });
      const grant = (mediaAssetRef: AssetRef, storefrontApplicationId?: string) =>
        coreAction(
          'grant-public-use',
          forApplication(mediaAssetRef, storefrontApplicationId),
          GrantPublicUseResultSchema,
        ).pipe(Effect.map(({ publicId }) => publicId));
      const revoke = (mediaAssetRef: AssetRef, storefrontApplicationId?: string) =>
        coreAction(
          'revoke-public-use',
          forApplication(mediaAssetRef, storefrontApplicationId),
          RevokePublicUseResultSchema,
        );

      /** The anonymous public route: whether Core Media still knows the address. */
      const addressStatus = (publicId: string) =>
        send(`${world.shellOrigin}${apiPrefix}${PUBLIC_MEDIA_PATH_PREFIX}${publicId}`, { method: 'HEAD' }).pipe(
          Effect.map(({ status }) => status),
        );

      const tokenA = yield* world.accessToken(world.storefront);
      const tokenB = yield* world.accessToken(second);
      /** One page request of one application: its text stands whatever the grants are. */
      const page = Effect.fn(function* page(bearer: string) {
        const answer = yield* world.storefrontCall({ bearer, path: `contents/${USE}?language=${language}` });
        const content = yield* answered(world, answer, ContentSchema);
        expect(content.title).toBe('Galerie');
        expect(content.mediaPublicUse).toBe('ANSWERED');
        expect(content.blocks.map(({ blockId }) => blockId)).toContain('intro');
        return { ids: publicIdsOf(content.blocks), text: answer.text };
      });
      /** What application A reads: nothing of the unit about the product it does not show. */
      const pageA = Effect.fn(function* pageA() {
        const answer = yield* page(tokenA);
        expect(Object.keys(answer.ids).toSorted()).toStrictEqual(['named', 'plain', 'shown']);
        return answer;
      });
      const idsOfB = Effect.fn(function* idsOfB() {
        const { ids } = yield* page(tokenB);
        return Object.fromEntries(Object.entries(ids).filter(([blockId]) => blockId in everywhere(null)));
      });

      // 1. No grant: no public id, and the text is complete.
      expect((yield* pageA()).ids).toStrictEqual(everywhere(null));
      expect(yield* idsOfB()).toStrictEqual(everywhere(null));

      // 2. Granted for every application: A and B are answered the same id. The image of the withheld unit is granted
      // too, and its id never leaves the edge.
      const tenantWide = yield* grant(photo);
      const withheldId = yield* grant(gated);
      const granted = yield* pageA();
      expect(granted.ids).toStrictEqual(everywhere(tenantWide));
      expect(granted.text).not.toContain(withheldId);
      expect(yield* idsOfB()).toStrictEqual(everywhere(tenantWide));
      expect(yield* addressStatus(tenantWide)).toBe(503);
      // Control: the withheld image's own address exists, so its absence above is the edge's withholding.
      expect(yield* addressStatus(withheldId)).toBe(503);

      // 3. A grant of A's own: A is answered its id, B stays on the tenant-wide one.
      const ownA = yield* grant(photo, applicationA);
      expect(ownA).not.toBe(tenantWide);
      expect((yield* pageA()).ids).toStrictEqual(everywhere(ownA));
      expect(yield* idsOfB()).toStrictEqual(everywhere(tenantWide));
      expect(yield* addressStatus(ownA)).toBe(503);

      // 4. A's own grant revoked: its address is gone at once, and A's next read gets the tenant-wide id.
      yield* revoke(photo, applicationA);
      expect(yield* addressStatus(ownA)).toBe(404);
      expect((yield* pageA()).ids).toStrictEqual(everywhere(tenantWide));
      expect(yield* idsOfB()).toStrictEqual(everywhere(tenantWide));

      // 5. Every grant revoked: no id, the text intact, the address gone.
      yield* revoke(photo);
      expect((yield* pageA()).ids).toStrictEqual(everywhere(null));
      expect(yield* idsOfB()).toStrictEqual(everywhere(null));
      expect(yield* addressStatus(tenantWide)).toBe(404);

      // 6. A grant for A alone: B is answered nothing.
      const onlyA = yield* grant(photo, applicationA);
      expect((yield* pageA()).ids).toStrictEqual(everywhere(onlyA));
      expect(yield* idsOfB()).toStrictEqual(everywhere(null));
      const readByB = yield* page(tokenB);
      expect(Object.values(readByB.ids).filter(Predicate.isString)).not.toContain(onlyA);
      expect(readByB.text).not.toContain(onlyA);
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'Content images on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'answers each Storefront Application the public id its grants give it, and none once they are revoked',
      () => readsPublicMedia,
      1_200_000,
    );
  },
);
