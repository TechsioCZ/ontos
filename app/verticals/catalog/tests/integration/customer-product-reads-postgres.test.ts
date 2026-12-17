import { generateKeyPairSync, sign } from 'node:crypto';

import { GatewayAssertionRedemptionService, GatewayAssertionReplayError } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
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
  Order,
  Redacted,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { CustomerProductDetailNotFoundProblemSchema } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductDetailRequest } from '@app/catalog-customer-product-contracts/customer-product-detail';
import { executeCustomerProductDetailWithAuthorization } from '@app/catalog-customer-product-contracts/customer-product-detail/client';
import type { CustomerProductPageRequest } from '@app/catalog-customer-product-contracts/customer-product-page';
import { executeCustomerProductPageWithAuthorization } from '@app/catalog-customer-product-contracts/customer-product-page/client';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { customerProductDetailReadApiLive } from '../../api/customer-product-detail-read-server.ts';
import { customerProductPageReadApiLive } from '../../api/customer-product-page-read-server.ts';
import { catalogApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
} from '../../shared/actions/govern-discovery-authority.ts';
import { DISCOVERY_SCOPE } from '../../shared/domain/discovery-field-use.ts';
import { catalogPersistenceForScope } from '../../src/persistence/catalog-persistence.ts';
import { discoveryAuthorityChangesForScope } from '../../src/persistence/discovery-authority-changes.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const catalogOrigin = 'http://catalog.test';
const productIdOf = (ref: { readonly resourceId: string }) => CustomerProductIdSchema.make(ref.resourceId);

type OwnerTransaction = Parameters<typeof discoveryAuthorityChangesForScope>[0];
type OwnerScope = Parameters<typeof discoveryAuthorityChangesForScope>[1];
const axisLabelReason = 'Observed sample axis label for customers';
const attributeDefinitionType = 'commerce.catalog.attribute-definition';

/** Approved labels of an axis in English and in Czech, of which only the English one is granted for display. */
const labelAxis = Effect.fn('CustomerProductReads.labelAxis')(function* labelAxis(
  transaction: OwnerTransaction,
  scope: OwnerScope,
  axisId: string,
  at: DateTime.Utc,
) {
  const { prepare } = discoveryAuthorityChangesForScope(transaction, scope, yield* nextId, at);
  const labels = [
    ['en', 'Surface finish'],
    ['cs', 'Povrch'],
  ] as const;
  for (const [locale, label] of labels) {
    const labelled = yield* prepare(
      {
        decision: {
          label,
          locale,
          resourceId: axisId,
          resourceType: attributeDefinitionType,
          revision: 1,
          state: 'APPROVED',
          tenantId: scope.tenantId,
        },
        expectedRevision: 0,
        kind: DISCOVERY_LOCALIZED_LABEL_CHANGE,
      },
      axisLabelReason,
    );
    yield* labelled.write;
  }
  const granted = yield* prepare(
    {
      decision: {
        effectiveFrom: at,
        revision: 1,
        state: 'GRANTED',
        target: {
          field: 'ATTRIBUTE_LABEL',
          language: 'en',
          resourceId: axisId,
          resourceType: attributeDefinitionType,
          scope: DISCOVERY_SCOPE,
          tenantId: scope.tenantId,
        },
        use: 'DISPLAY',
      },
      evidenceRefs: [],
      expectedRevision: 0,
      kind: DISCOVERY_FIELD_GRANT_CHANGE,
    },
    axisLabelReason,
  );
  yield* granted.write;
});

it.live(
  'serves only Catalog-ready ACTIVE Products and their recorded ACTIVE Variants to the customer reads',
  () =>
    Effect.gen(function* customerProductReadsPostgres() {
      const composition = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'stabilization-1252-retired-sibling',
      });
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          allowedAudiences: ['catalog'],
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: composition.composition.revision,
          moduleKeys: ['commerce.catalog'],
          ownerRegistration: catalogRegistration,
          runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const accessLayer = fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer));
      const accessContext = yield* Layer.build(accessLayer);
      const { principalId } = fixture.manager;
      const effectiveAt = DateTime.toDateUtc(composition.observedAt);

      // Three Catalog-ready Products made by the real owner producers, and one DRAFT that never becomes public.
      const prepared = yield* fixture
        .prepareOwner((transaction, scope) =>
          Effect.gen(function* prepareProducts() {
            const first = yield* produceCatalogSelection(
              transaction,
              scope,
              principalId,
              effectiveAt,
              undefined,
              false,
            );
            const second = yield* produceCatalogSelection(
              transaction,
              scope,
              principalId,
              effectiveAt,
              first.ownerDefinitions,
              false,
            );
            const third = yield* produceCatalogSelection(
              transaction,
              scope,
              principalId,
              effectiveAt,
              first.ownerDefinitions,
              true,
            );
            const catalog = yield* catalogPersistenceForScope(transaction, scope);
            const draft = yield* catalog.create({
              actionInvocationId: yield* nextId,
              description: 'Observed sample that is not yet released',
              name: 'Unreleased sample',
              principalId,
              reason: 'Observed sample that is not yet released',
              tenantId: scope.tenantId,
              variantId: yield* nextId,
            });
            return { draft, first, second, third };
          }),
        )
        .pipe(Effect.provideContext(accessContext));
      const { draft, first, second, third } = prepared;
      assert('product' in draft);

      // The finish axis has an approved label in English and in Czech, but only the English one is granted for display.
      const axisId = first.attributeDefinitionRef.resourceId;
      const labelAt = DateTime.subtract(yield* DateTime.now, { minutes: 1 });
      yield* fixture
        .prepareOwner((transaction, scope) => labelAxis(transaction, scope, axisId, labelAt))
        .pipe(Effect.provideContext(accessContext));

      const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
      const kid = 'catalog-customer-product-reads';
      const tokenIssuer = 'https://disposable-shell.ontos.test';
      const jwks = JSON.stringify({
        keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
      });
      const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
      const authorization = Effect.fn('CustomerProductReads.authorization')(function* authorization() {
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
            sub: principalId,
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
          }),
        ).toString('base64url');
        const content = `${header}.${payload}`;
        return `Bearer ${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
      });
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
      const handlers = Layer.merge(customerProductPageReadApiLive, customerProductDetailReadApiLive).pipe(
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
            HttpApiBuilder.layer(
              HttpApi.make('CatalogApi')
                .add(catalogApi.groups.customerProductPage)
                .add(catalogApi.groups.customerProductDetail),
            ).pipe(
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
      const inProcess: typeof fetch = async (input, init) => await app.handler(new Request(input, init), emptyContext);
      const options = { baseUrl: catalogOrigin, compositionRevision: composition.composition.revision };
      const ask = Effect.fn('CustomerProductReads.ask')(function* ask(request: CustomerProductPageRequest['request']) {
        return yield* executeCustomerProductPageWithAuthorization(
          { request },
          yield* authorization(),
          yield* nextId,
          options,
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, inProcess));
      });
      /** One candidate page and the summaries of all of it, as the two questions of a list answer them. */
      const page = Effect.fn('CustomerProductReads.page')(function* page(input: {
        readonly cursor?: CustomerProductId;
        readonly limit: number;
        readonly locale: string;
      }) {
        const { cursor, limit, locale } = input;
        const view = 'CANDIDATES' as const;
        const found = yield* ask(cursor === undefined ? { limit, view } : { cursor, limit, view });
        assert(found.view === 'CANDIDATES');
        const [head, ...tail] = found.productIds;
        assert(head !== undefined);
        const summarized = yield* ask({ locale, productIds: [head, ...tail], view: 'SUMMARIES' });
        assert(summarized.view === 'SUMMARIES');
        const { items } = summarized;
        return found.completeness === 'MORE_CANDIDATES'
          ? { completeness: found.completeness, items, nextCursor: found.nextCursor }
          : { completeness: found.completeness, items };
      });
      const detail = Effect.fn('CustomerProductReads.detail')(function* detail(payload: CustomerProductDetailRequest) {
        return yield* executeCustomerProductDetailWithAuthorization(
          payload,
          yield* authorization(),
          yield* nextId,
          options,
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, inProcess));
      });
      const retire = (variantRef: (typeof first)['selected']['variantRef']) =>
        fixture
          .prepareOwner((transaction, scope) =>
            Effect.gen(function* retireVariant() {
              return yield* variantPersistenceForScope(transaction, scope).retire({
                actionInvocationId: yield* nextId,
                evidenceRefs: [],
                expectedRevision: 2,
                principalId,
                reason: 'The physical sample is withdrawn',
                variantRef,
              });
            }),
          )
          .pipe(Effect.provideContext(accessContext));

      const readyIds = EffectArray.sort(
        [first, second, third].map(({ selected }) => productIdOf(selected.productRef)),
        Order.String,
      );
      const summaries = readyIds.map((productId) => ({
        locale: 'en',
        name: 'Observed sample',
        productId,
        translationStatus: 'PRESENT',
      }));
      expect(yield* page({ limit: 50, locale: 'en' })).toEqual({
        completeness: 'CANDIDATES_EXHAUSTED',
        items: summaries,
      });
      // The DRAFT Product is not even a candidate: the traversal ends exactly after the three ACTIVE Products.
      expect(yield* page({ limit: 3, locale: 'en' })).toEqual({
        completeness: 'CANDIDATES_EXHAUSTED',
        items: summaries,
      });
      expect(yield* page({ limit: 2, locale: 'en' })).toEqual({
        completeness: 'MORE_CANDIDATES',
        items: summaries.slice(0, 2),
        nextCursor: readyIds[1],
      });
      const [, cursor] = readyIds;
      assert(cursor !== undefined);
      expect(yield* page({ cursor, limit: 2, locale: 'en' })).toEqual({
        completeness: 'CANDIDATES_EXHAUSTED',
        items: summaries.slice(2),
      });
      expect((yield* page({ limit: 1, locale: 'cs' })).items).toEqual([
        { locale: 'cs', productId: readyIds[0], translationStatus: 'MISSING_TRANSLATION' },
      ]);

      const productId = productIdOf(first.selected.productRef);
      const variantIds = EffectArray.sort(
        [first.selected, first.alternate].map(({ variantRef }): string => variantRef.resourceId),
        Order.String,
      );
      const finishKey = expect.stringMatching(/^[0-9a-f]{64}$/u);
      const finish = { items: [{ kind: 'TEXT' }], key: finishKey };
      const english = yield* detail({ locale: 'en', productId });
      expect(english).toEqual({
        locale: 'en',
        name: 'Observed sample',
        productId,
        translationStatus: 'PRESENT',
        variantAxes: [{ axisId, label: 'Surface finish', values: [finish, finish] }],
        variants: variantIds.map((variantId) => ({
          axisValues: [{ axisId, key: finishKey }],
          unitId: expect.any(String),
          unitLabel: expect.any(String),
          variantId,
        })),
      });
      // The two Variants are told apart by their finish; a text's words are never given, in any locale.
      const finishOf = (variantId: string) =>
        english.variants.find((variant) => variant.variantId === variantId)?.axisValues?.[0]?.key;
      const selectedFinish = finishOf(first.selected.variantRef.resourceId);
      const alternateFinish = finishOf(first.alternate.variantRef.resourceId);
      expect(selectedFinish).not.toBe(alternateFinish);
      expect(JSON.stringify(english)).not.toContain('matte');
      // The Czech label is approved but not granted for display: the axis has no label, and none is borrowed.
      const czech = yield* detail({ locale: 'cs', productId });
      expect(czech.variantAxes).toEqual([{ axisId, values: [finish, finish] }]);
      const hidden = (id: CustomerProductId) => detail({ locale: 'en', productId: id }).pipe(Effect.flip);
      const absent = yield* hidden(CustomerProductIdSchema.make(yield* nextId));
      const unreleased = yield* hidden(productIdOf(draft.product.productRef));
      expect(Schema.is(CustomerProductDetailNotFoundProblemSchema)(absent)).toBe(true);
      expect(Schema.is(CustomerProductDetailNotFoundProblemSchema)(unreleased)).toBe(true);

      // PostgreSQL compares a uuid by value, so an id spelled in upper case finds the same Product.
      const upperCased = CustomerProductIdSchema.make(productId.toUpperCase());
      expect(upperCased).not.toBe(productId);
      expect(yield* ask({ locale: 'cs', productIds: [upperCased], view: 'SUMMARIES' })).toEqual({
        examinedThrough: upperCased,
        items: [{ locale: 'cs', productId: upperCased, translationStatus: 'MISSING_TRANSLATION' }],
        view: 'SUMMARIES',
      });
      // The detail finds it too. Its recorded Variants are matched by the id's text, so what it answers further is
      // not asserted here.
      const upperCasedDetail = yield* detail({ locale: 'cs', productId: upperCased }).pipe(
        Effect.catch((error) => Effect.succeed(error)),
      );
      expect(Schema.is(CustomerProductDetailNotFoundProblemSchema)(upperCasedDetail)).toBe(false);

      const isRetired = (outcome: Effect.Success<ReturnType<typeof retire>>) =>
        Match.value(outcome).pipe(
          Match.tag('retired', () => true),
          Match.orElse(() => false),
        );
      expect(isRetired(yield* retire(first.selected.variantRef))).toBe(true);
      const afterRetirement = yield* detail({ locale: 'en', productId });
      expect(afterRetirement).toMatchObject({
        variants: [
          { axisValues: [{ axisId, key: alternateFinish }], variantId: first.alternate.variantRef.resourceId },
        ],
      });
      // The retired Variant's finish is gone with it: no value, count or gap tells of it.
      expect(afterRetirement.variantAxes).toEqual([
        { axisId, label: 'Surface finish', values: [{ items: [{ kind: 'TEXT' }], key: alternateFinish }] },
      ]);
      assert(selectedFinish !== undefined);
      expect(JSON.stringify(afterRetirement)).not.toContain(selectedFinish);
      expect(isRetired(yield* retire(first.alternate.variantRef))).toBe(true);
      expect(Schema.is(CustomerProductDetailNotFoundProblemSchema)(yield* hidden(productId))).toBe(true);
      expect((yield* page({ limit: 50, locale: 'en' })).items.map((item) => item.productId)).toEqual(
        readyIds.filter((id) => id !== productId),
      );

      // A Product whose Unit proof is stably missing is only hidden; its neighbour on the same page stays listed.
      yield* Effect.gen(function* breakUnitProof() {
        const admin = yield* PgClient.PgClient;
        // A state no owner write produces: the Variants' Unit points at a rule revision that was never recorded.
        yield* admin`update catalog.product_units set current_rule_revision = current_rule_revision + 1
          where unit_id in (select unit_id from catalog.variant_unit_divisibility where ${admin.in('variant_id', [
            second.selected.variantRef.resourceId,
            second.alternate.variantRef.resourceId,
          ])})`;
      }).pipe(
        Effect.provide(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provide(Reactivity.layer),
          ),
        ),
      );
      const unprovable = productIdOf(second.selected.productRef);
      expect(Schema.is(CustomerProductDetailNotFoundProblemSchema)(yield* hidden(unprovable))).toBe(true);
      expect((yield* page({ limit: 50, locale: 'en' })).items.map((item) => item.productId)).toEqual([
        productIdOf(third.selected.productRef),
      ]);
    }).pipe(Effect.scoped, Effect.provide(retiredSiblingTestServices)),
  120_000,
);
