import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  makeContextPermissionRelationshipMutationLive,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { ProductUuidSchema } from '@app/catalog/domain/product';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Redacted,
  Schema,
  pipe,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { readSymmyProductCatalogFacts } from '../../apps/shell-super-app/api/symmy/product-batch-facts.ts';
import { mapSymmyProductsBatchRequest } from '../../apps/shell-super-app/api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../apps/shell-super-app/api/symmy/products-batch-request-contract.ts';
import { ActionPrincipalVerifierLive } from '../../verticals/catalog/api/auth/action-principal.ts';
import { catalogSourceProductsReadApiLive } from '../../verticals/catalog/api/catalog-source-products-read-server.ts';
import { createProductActionApiLive } from '../../verticals/catalog/api/create-product-action-server.ts';
import { createVariantActionApiLive } from '../../verticals/catalog/api/create-variant-action-server.ts';
import {
  CreateProductPayloadSchema,
  CreateProductResultSchema,
} from '../../verticals/catalog/shared/actions/create-product.ts';
import type { CreateProductPayload } from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  CreateVariantPayloadSchema,
  CreateVariantResultSchema,
} from '../../verticals/catalog/shared/actions/create-variant.ts';
import type { CreateVariantPayload } from '../../verticals/catalog/shared/actions/create-variant.ts';
import { catalogApi } from '../../verticals/catalog/shared/api.ts';
import {
  CreateProductActionCommitIndeterminateProblemSchema,
  CreateProductActionConflictProblemSchema,
} from '../../verticals/catalog/shared/apis/create-product-action.ts';
import { ultramodernApiMarker } from '../../verticals/catalog/shared/ultramodern-build.ts';
import { createProductAction } from '../../verticals/catalog/src/actions/create-product.action.ts';
import { createVariantAction } from '../../verticals/catalog/src/actions/create-variant.action.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeCreateVariantWithAuthorization } from '../../verticals/catalog/src/api/create-variant-action-client.ts';
import { requireExecutionResult } from '../../verticals/catalog/tests/support/action-execution-result.ts';
import { createCatalogDeniedAccess } from '../../verticals/catalog/tests/support/live-access-authority.ts';
import { catalogRegistration } from '../../verticals/catalog/vertical.registration.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import type { SymmyProductRows } from '../../verticals/symmy-integration/shared/domain/symmy-product-batch.ts';
import { uuidFromDigest } from '../../verticals/symmy-integration/src/persistence/derived-identity.ts';
import { buildSymmyProductPlan } from '../../verticals/symmy-integration/src/persistence/symmy-product-plan.ts';

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const sourceRouteId = '66666666-6666-4666-8666-666666666666';
const namespace = 'variant-identity-products';
const catalogModule = 'commerce.catalog';
const mappingVersion = 'mapping-v1';
const productRecord = 'product:erpId:P-1';

const operation = (entrypointKey: string, schemaVersion: string) => ({
  entrypointKey,
  moduleId: catalogModule,
  schemaVersion,
});
const templateOf = (issuerId: string) => {
  const item = (entityKind: string, entrypointKey: string) => ({
    effects: [{ effectKey: 'enrolled', operation: operation(entrypointKey, '2') }],
    itemKey: `enrolled-${entityKind.toLowerCase()}`,
    source: { entityKind, issuerId, sourceNamespace: namespace, sourceRecordId: `enrolled-${entityKind}` },
  });
  return Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    items: [item('PRODUCT', 'commerce.catalog.create-product'), item('VARIANT', 'commerce.catalog.create-variant')],
    sourceMappingVersion: mappingVersion,
    sourceRouteId,
  });
};

type ProductsBody = (typeof SymmyProductsBatchRequestSchema)['Encoded'];
const body = (name: string, variants: EffectArray.NonEmptyReadonlyArray<string>): ProductsBody => ({
  products: [
    {
      identifier: { type: 'erpId' as const, value: 'P-1' },
      name,
      variants: pipe(
        variants,
        EffectArray.map((value) => ({ identifier: { type: 'variantId' as const, value } })),
      ),
    },
  ],
});

/** The Catalog payloads of a planned product: its create, and each further variant once the Product exists. */
const plannedCreate = (plan: SymmyFixtureExecutionPlan) =>
  Effect.fromOption(
    Option.fromUndefinedOr(
      plan.items
        .flatMap(({ effects }) => effects)
        .flatMap(({ intent }) =>
          Option.toArray(
            Match.value(intent).pipe(
              Match.when({ _tag: 'CatalogCreateProduct' }, ({ payload }) => payload),
              Match.option,
            ),
          ),
        )[0],
    ),
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(CreateProductPayloadSchema))));
const plannedVariants = (plan: SymmyFixtureExecutionPlan) =>
  plan.items
    .flatMap(({ effects }) => effects)
    .flatMap(({ intent }) =>
      Option.toArray(
        Match.value(intent).pipe(
          Match.when({ _tag: 'CatalogCreateVariantFromProductEffect' }, ({ payload }) => payload),
          Match.option,
        ),
      ),
    );

it.live(
  'keeps qualified Variant identities apart and re-sends existing Products by the ids Catalog holds',
  () =>
    Effect.gen(function* variantIdentity() {
      const composition = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'stabilization-1196-product-create',
      });
      const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
      const adminContext = yield* Layer.build(
        PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
          Layer.provideMerge(Reactivity.layer),
        ),
      );
      const admin = Context.get(adminContext, PgClient.PgClient);
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [createProductAction.descriptor.actionKey, createVariantAction.descriptor.actionKey],
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          allowedAudiences: ['catalog'],
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: composition.composition.revision,
          moduleKeys: [catalogModule],
          ownerRegistration: catalogRegistration,
          runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const { tenantId } = fixture;
      const deniedAccess = createCatalogDeniedAccess();
      const accessLayer = fixture.layer.pipe(Layer.provide(deniedAccess.layer));
      const permissions = yield* makeContextPermissionRelationshipMutationLive();
      const principal = { principalId: fixture.manager.principalId, tenantId };
      const targets = [
        { moduleId: catalogModule, permission: 'module.access' as const },
        { moduleId: catalogModule, permission: 'commerce.catalog.read.catalog-source-products' as const },
      ];
      yield* Effect.forEach(
        targets,
        (target) => permissions.mutate({ operation: 'grant', principal, target, tenantId }),
        { concurrency: 1 },
      );
      yield* Effect.addFinalizer(() =>
        Effect.forEach(targets, (target) => permissions.mutate({ operation: 'revoke', principal, target, tenantId }), {
          concurrency: 1,
        }).pipe(Effect.asVoid, Effect.orDie),
      );
      const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
      const kid = 'symmy-variant-identity';
      const tokenIssuer = 'https://disposable-shell.ontos.test';
      const jwks = JSON.stringify({
        keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
      });
      const token = Effect.fn('VariantIdentity.token')(function* token() {
        const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(
          JSON.stringify({
            aud: 'catalog',
            compositionRevision: composition.composition.revision,
            exp: now + 300,
            iat: now,
            iss: tokenIssuer,
            jti: yield* nextId,
            principal: fixture.manager,
            sub: fixture.manager.principalId,
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
          }),
        ).toString('base64url');
        const content = `${header}.${payload}`;
        return `${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
      });
      // Catalog production redemption is unconfigured; only this configured test store is substituted.
      const redeemed = new Set<string>();
      const redemption = Layer.succeed(GatewayAssertionRedemptionService, {
        consume: ({ jti }) =>
          Effect.suspend(() => {
            if (redeemed.has(jti)) {
              return Effect.fail(new GatewayAssertionReplayError({ reason: 'Assertion already redeemed' }));
            }
            redeemed.add(jti);
            return Effect.void;
          }),
      });
      const api = HttpApi.make('CatalogApi')
        .add(catalogApi.groups.createProductAction)
        .add(catalogApi.groups.createVariantAction)
        .add(catalogApi.groups.catalogSourceProducts);
      const handlers = Layer.mergeAll(
        createProductActionApiLive,
        createVariantActionApiLive,
        catalogSourceProductsReadApiLive,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            ActionPrincipalVerifierLive,
            makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
          ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
        ),
        Layer.provide(redemption),
        Layer.provide(accessLayer),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: tokenIssuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks }),
          ),
        ),
      );
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(api).pipe(
              Layer.provide(handlers),
              Layer.provideMerge(accessLayer),
              Layer.provide(HttpServer.layerServices),
              Layer.provide(NodeCrypto.layer),
            ),
            { disableLogger: true },
          ),
        ),
        (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
      );
      // The Shell relay URL of the Catalog release is served by the in-process Catalog handlers.
      const nativeFetch: typeof fetch = (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname.replace(/^.*\/catalog-api(?=\/reads\/)/u, '');
        return app.handler(new Request(new URL(path, 'https://catalog.ontos.test'), request), emptyContext);
      };
      const transport = Effect.fn('VariantIdentity.transport')(function* transport() {
        return {
          baseUrl: 'https://catalog.ontos.test',
          compositionRevision: composition.composition.revision,
          idempotencyKey: yield* nextId,
        };
      });
      const createProduct = Effect.fn('VariantIdentity.createProduct')(function* create(payload: CreateProductPayload) {
        return yield* requireExecutionResult(
          CreateProductResultSchema,
          executeCreateProductWithAuthorization(
            payload,
            `Bearer ${yield* token()}`,
            yield* nextId,
            yield* transport(),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });
      const createVariant = Effect.fn('VariantIdentity.createVariant')(function* create(payload: CreateVariantPayload) {
        return yield* requireExecutionResult(
          CreateVariantResultSchema,
          executeCreateVariantWithAuthorization(
            payload,
            `Bearer ${yield* token()}`,
            yield* nextId,
            yield* transport(),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });

      /** What the Shell reads for the rows through the real Catalog source read. */
      const readFacts = (issuerId: string, products: SymmyProductRows) =>
        readSymmyProductCatalogFacts(
          {
            admission: {
              acquireOwnerAssertion: () =>
                token().pipe(
                  Effect.orDie,
                  Effect.provide(nativeServices),
                  Effect.map((assertion) => ({
                    apiBaseUrl: '/shell-super-app-api/module-api/catalog/release/catalog-api',
                    assertion: Redacted.make(assertion),
                    compositionRevision: composition.composition.revision,
                  })),
                ),
              apiBaseUrl: '/unused',
              assertion: Redacted.make('unused'),
              compositionRevision: composition.composition.revision,
            },
            products,
            routeScope: {
              allowedOwnerOperations: [operation('commerce.catalog.api.catalog-source-products', '1')],
              issuerId,
              mappingVersion,
              routeId: sourceRouteId,
              routeRevision: 'r1',
              sourceNamespace: namespace,
              sourceRouteId,
              tenantId,
            },
          },
          nextId.pipe(Effect.orDie, Effect.provide(nativeServices)),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch), Effect.map(Option.getOrThrow));
      const rowsOf = Effect.fn('VariantIdentity.rows')(function* rows(request: ProductsBody) {
        const decoded = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)(request);
        return yield* mapSymmyProductsBatchRequest(decoded, tenantId);
      });
      /** One fresh admission: the facts as Catalog holds them now, then the plan built from them. */
      const admit = Effect.fn('VariantIdentity.admit')(function* admit(
        issuerId: string,
        key: string,
        request: ProductsBody = body('Chair', ['V-1', 'V-2']),
        facts?: Effect.Success<ReturnType<typeof readFacts>>,
      ) {
        const rows = yield* rowsOf(request);
        const plan = yield* buildSymmyProductPlan({
          catalog: facts ?? (yield* readFacts(issuerId, rows)),
          digest,
          idempotencyKey: key,
          legalEntityId: Option.getOrUndefined(Option.none<string>()),
          priceGroups: [],
          receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
          route: { mappingVersion, routeId: sourceRouteId },
          rows,
          template: templateOf(issuerId),
          tenantId,
        });
        return Option.getOrThrow(plan);
      });
      const execute = Effect.fn('VariantIdentity.execute')(function* execute(plan: SymmyFixtureExecutionPlan) {
        const product = yield* createProduct(yield* plannedCreate(plan));
        const further = yield* Effect.forEach(
          plannedVariants(plan),
          (payload) =>
            Schema.decodeUnknownEffect(Schema.toType(CreateVariantPayloadSchema))({
              ...payload,
              classification: { ...payload.classification, productRef: product.product.productRef },
              productRef: product.product.productRef,
            }).pipe(Effect.flatMap(createVariant)),
          { concurrency: 1 },
        );
        return {
          productId: product.product.productRef.resourceId,
          variantIds: [product.variantId, ...further.map(({ variant }) => variant.variantId)],
        };
      });
      const Counts = Schema.Tuple([Schema.Struct({ products: Schema.Int, variants: Schema.Int })]);
      const counts = () =>
        admin`select
          (select count(*)::integer from catalog.products where tenant_id=${tenantId}) as products,
          (select count(*)::integer from catalog.product_variants where tenant_id=${tenantId}) as variants`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Counts)),
          Effect.map(([row]) => row),
        );
      const conflictOf = (plan: SymmyFixtureExecutionPlan) =>
        plannedCreate(plan).pipe(Effect.flatMap(createProduct), Effect.flip);

      // The same record texts of two issuers are two Products with their own Variants.
      const first = yield* execute(yield* admit('issuer-a', 'key-a'));
      const second = yield* execute(yield* admit('issuer-b', 'key-b'));
      expect(new Set([...first.variantIds, ...second.variantIds]).size).toBe(4);
      expect(second.productId).not.toBe(first.productId);
      expect(yield* counts()).toEqual({ products: 2, variants: 4 });

      // A Product created by an earlier plan, whose Variant ids did not name the source.
      const unqualified = (variantRecord: string) =>
        uuidFromDigest(
          createHash('sha256')
            .update(`variant\u0000${tenantId}\u0000${productRecord}\u0000${variantRecord}`)
            .digest('hex'),
        );
      const legacyIds = ['variant:variantId:V-1', 'variant:variantId:V-2'].map(unqualified);
      const [legacyInitial, legacyFurther] = legacyIds;
      assert.isDefined(legacyInitial);
      assert.isDefined(legacyFurther);
      const nothingHeld = {
        issuerId: 'issuer-c',
        products: [],
        recordNamespace: namespace,
        routeScope: sourceRouteId,
      };
      const legacyPlan = yield* admit('issuer-c', 'key-legacy', undefined, {
        ...nothingHeld,
        products: [
          {
            recordId: productRecord,
            variants: [
              {
                recordId: 'variant:variantId:V-1',
                variantId: yield* Schema.decodeUnknownEffect(ProductUuidSchema)(legacyInitial),
              },
              {
                recordId: 'variant:variantId:V-2',
                variantId: yield* Schema.decodeUnknownEffect(ProductUuidSchema)(legacyFurther),
              },
            ],
          },
        ],
      });
      const legacy = yield* execute(legacyPlan);
      expect(legacy.variantIds).toEqual(legacyIds);
      const afterLegacy = yield* counts();
      // A new id alone would change the create intent Catalog recorded.
      const hashedAgain = yield* conflictOf(yield* admit('issuer-c', 'key-hashed', undefined, nothingHeld));
      expect(Schema.is(CreateProductActionConflictProblemSchema)(hashedAgain)).toBe(true);
      // Reading what Catalog holds keeps the targets under a new key.
      expect(yield* execute(yield* admit('issuer-c', 'key-resent'))).toEqual(legacy);
      expect(yield* counts()).toEqual(afterLegacy);

      // A changed product and another initial variant are typed conflicts, never a second Product.
      for (const changed of [body('Renamed chair', ['V-1', 'V-2']), body('Chair', ['V-2', 'V-1'])]) {
        const conflict = yield* conflictOf(yield* admit('issuer-c', 'key-changed', changed));
        expect(Schema.is(CreateProductActionConflictProblemSchema)(conflict)).toBe(true);
      }
      expect(yield* counts()).toEqual(afterLegacy);

      // The create commits and its response is lost: a re-send reads the Product and asks for the same targets.
      const lostPlan = yield* admit('issuer-d', 'key-lost');
      const lostCreate = yield* plannedCreate(lostPlan);
      fixture.faultNextTransaction('lost-ack');
      const lost = yield* createProduct(lostCreate).pipe(Effect.flip);
      expect(Schema.is(CreateProductActionCommitIndeterminateProblemSchema)(lost)).toBe(true);
      const resentPlan = yield* admit('issuer-d', 'key-after-loss');
      expect((yield* plannedCreate(resentPlan)).variantId).toBe(lostCreate.variantId);
      const recovered = yield* execute(resentPlan);
      expect(recovered.variantIds[0]).toBe(lostCreate.variantId);
      expect(yield* counts()).toEqual({ products: afterLegacy.products + 1, variants: afterLegacy.variants + 2 });

      // A refused read admits nothing.
      deniedAccess.deny(fixture.manager.principalId, 'commerce.catalog.catalog-source-products.read');
      const refused = yield* readFacts('issuer-a', yield* rowsOf(body('Chair', ['V-1']))).pipe(Effect.flip);
      expect(refused).toMatchObject({ status: 403 });
    }).pipe(Effect.provide(nativeServices)),
  180_000,
);
