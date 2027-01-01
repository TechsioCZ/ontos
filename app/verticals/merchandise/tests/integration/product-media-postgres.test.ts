import { randomUUID } from 'node:crypto';
import {
  ActionCommitIndeterminate,
  ActionRuntime,
  DATABASE_POOLS,
  ReadHandlerNotFound,
  ReadRuntime,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { MediaRestoreHold, ObjectStorage } from '@app/core-runtime/media/edge';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { MediaImageReferenceSchema } from '@app/merchandise-storefront-contracts/product-images';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { mediaAssetRenditions, mediaAssets } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeMediaRestoreHold } from '../../../../packages/core-runtime/src/media/restore-hold.ts';
import { makeInMemoryObjectStorage } from '../../../../packages/core-runtime/src/testing/media-object-storage.ts';
import { changeProductImagesAction } from '../../src/actions/change-product-images.action.ts';
import { mediaRead } from '../../src/api/media.read.ts';
import { catalogHeads, products } from '../../src/database/schema.ts';
import { insertSnapshotPart, whereScope } from '../../src/services/merchandise-store.ts';
import { CompanyTaxRatesSchema, TaxRateSource } from '../../src/services/tax-rates.ts';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { TEST_COMPANY_TAX_RATES, TEST_PRICING, TEST_TAX_BOOK } from '../support/tax-fixtures.ts';
import { catalogState } from './support/merchandise-database.ts';

const photo = {
  filename: 'photo.png',
  full: {
    contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJxQAAAAASUVORK5CYII=',
    height: 1,
    width: 1,
  },
  thumbnail: { contentBase64: '/9j/4AAQSkZJRgAB/9k=' },
};

const photoProducts = catalogState.products.filter(({ id }) => id === 'p3' || id === 'p4');

// The owner, database, transaction guard, replay and access evidence are real. Only object storage and the
// fixture's access decision are synthetic; no production host, credentials or application data are involved.
it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })(
  'product photos',
  (suite) => {
    suite.effect(
      'uploads once, replays a reference and serves only linked renditions without retaining bytes in SQL',
      () =>
        Effect.gen(function* uploadAndReplay() {
          const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
          const fixture = yield* Effect.acquireRelease(
            makeLiveOperationFixture({
              access: 'allowed',
              actionKeys: [changeProductImagesAction.descriptor.actionKey],
              adminConnectionString: Redacted.make(connections.admin.connectionString),
              allowedAudiences: ['merchandise'],
              authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              compositionRevision: 'a'.repeat(64),
              moduleAccess: 'configured-modules',
              moduleKeys: ['demo.merchandise'],
              ownerRegistration: merchandiseRegistration,
              runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
            }),
            (value) => value.close().pipe(Effect.orDie),
          );
          const scope = { legalEntityId: fixture.legalEntityId, tenantId: fixture.tenantId };
          const principal = { ...fixture.manager, legalEntityId: scope.legalEntityId };
          const storage = yield* makeInMemoryObjectStorage({
            attestsSha256: true,
            providerId: 'r2-image:0123456789abcdef',
            versionRefs: 'content',
          });
          const services = yield* Layer.build(
            Layer.mergeAll(
              fixture.layer,
              UnrecordedStaffWritersLive,
              Layer.succeed(ObjectStorage, { ...storage.service, conditionalCreate: true as const }),
              Layer.succeed(MediaRestoreHold, makeMediaRestoreHold()),
              Layer.succeed(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
              Layer.succeed(
                ActiveApplicationCompositionService,
                makeActiveApplicationCompositionService(Effect.die('Unexpected active composition read')),
              ),
              Layer.mock(GatewayPrincipalVerifierConfiguration, {}),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die('Unexpected reference HTTP call')),
              ),
              Layer.succeed(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request('https://merchandise.test/photo')),
              ),
            ),
          );
          yield* fixture
            .prepareOwner(
              (transaction) =>
                Effect.gen(function* seedProducts() {
                  const part = {
                    movements: [],
                    orders: [],
                    products: photoProducts,
                  };
                  yield* insertSnapshotPart(transaction, scope, part, TEST_PRICING.rates, TEST_PRICING.held);
                  const taxRates = yield* Schema.encodeEffect(CompanyTaxRatesSchema)(TEST_COMPANY_TAX_RATES);
                  yield* transaction.insert(catalogHeads).values({ ...scope, revision: 1, taxRates });
                }),
              'required',
            )
            .pipe(Effect.provideContext(services));
          const key = randomUUID();
          const upload = () =>
            Context.get(services, ActionRuntime)
              .runAction({
                payload: {
                  command: { _tag: 'ChangeProductImages', change: { _tag: 'Upload', image: photo }, id: 'p3' },
                  expectedRevision: 1,
                },
                principal,
                registration: changeProductImagesAction,
                savedReply: 'answer',
                transport: { correlationId: randomUUID(), idempotencyKey: key },
              })
              .pipe(Effect.provideContext(services));
          fixture.faultNextTransaction('lost-ack');
          expect(yield* upload().pipe(Effect.flip)).toBeInstanceOf(ActionCommitIndeterminate);
          const afterUpload = yield* storage.calls;
          expect(afterUpload.filter(({ operation }) => operation === 'put')).toHaveLength(2);
          const result = yield* upload();
          const image = yield* Schema.decodeUnknownEffect(MediaImageReferenceSchema)(result.image);
          expect(yield* upload()).toEqual(result);
          expect(yield* storage.calls).toEqual(afterUpload);
          const read = (productId: string, rendition: 'full' | 'thumbnail') =>
            Context.get(services, ReadRuntime)
              .runRead({
                input: { image, productId, rendition },
                principal,
                registration: mediaRead,
                transport: { correlationId: randomUUID() },
              })
              .pipe(Effect.provideContext(services));
          expect(yield* read('p4', 'full').pipe(Effect.flip)).toBeInstanceOf(ReadHandlerNotFound);
          expect(yield* storage.calls).toEqual(afterUpload);
          const full = yield* read('p3', 'full');
          const thumbnail = yield* read('p3', 'thumbnail');
          expect(full.contentBase64).toBe(photo.full.contentBase64);
          expect(thumbnail.contentBase64).toBe(photo.thumbnail.contentBase64);
          const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
          const evidence = yield* fixture.evidence(admin.executor);
          const invocations = evidence.invocations.filter(
            ({ actionKey }) => actionKey === changeProductImagesAction.descriptor.actionKey,
          );
          expect(invocations).toHaveLength(1);
          expect(image).toBe(`media:${invocations[0]?.actionInvocationId}`);
          for (const { contentSha256 } of [full, thumbnail]) {
            expect(evidence.accesses).toContainEqual(
              expect.objectContaining({
                evidenceCaptureMode: 'hash_only',
                resultFingerprintHash: contentSha256,
                targetResourceId: invocations[0]?.actionInvocationId,
              }),
            );
          }
          const assets = yield* admin.executor
            .select()
            .from(mediaAssets)
            .where(eq(mediaAssets.tenantId, scope.tenantId));
          const renditions = yield* admin.executor
            .select()
            .from(mediaAssetRenditions)
            .where(eq(mediaAssetRenditions.tenantId, scope.tenantId))
            .orderBy(mediaAssetRenditions.rendition);
          expect(assets).toHaveLength(1);
          const metadata = {
            mediaAssetId: invocations[0]?.actionInvocationId,
            storageProvider: storage.service.providerId,
          };
          expect(assets[0]).toMatchObject({ ...metadata, processingStatus: 'ready' });
          expect(renditions).toMatchObject([
            { ...metadata, bytes: null, contentSha256: full.contentSha256, rendition: 'full' },
            { ...metadata, bytes: null, contentSha256: thumbnail.contentSha256, rendition: 'thumbnail' },
          ]);
          const rows = yield* admin.executor.select().from(products).where(whereScope(products, scope));
          expect(rows.find(({ id }) => id === 'p3')?.document).toMatchObject({ images: [image] });
          const heads = yield* admin.executor.select().from(catalogHeads).where(whereScope(catalogHeads, scope));
          const persisted = JSON.stringify({ assets, evidence, heads, renditions, rows }, (_key, value) =>
            Predicate.isBigInt(value) ? String(value) : value,
          );
          for (const forbidden of ['contentBase64', photo.full.contentBase64, photo.thumbnail.contentBase64]) {
            expect(persisted.includes(forbidden)).toBe(false);
          }
        }),
      { timeout: 90_000 },
    );
  },
);
