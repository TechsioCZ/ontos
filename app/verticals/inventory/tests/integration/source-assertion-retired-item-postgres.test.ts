import { generateKeyPairSync, sign } from 'node:crypto';

import { GatewayAssertionRedemptionService, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Context, DateTime, Duration, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { correctCatalogToStockBindingActionApiLive } from '../../api/correct-catalog-to-stock-binding-action-server.ts';
import { createStockLocationActionApiLive } from '../../api/create-stock-location-action-server.ts';
import { defineSourceProvisioningPolicyActionApiLive } from '../../api/define-source-provisioning-policy-action-server.ts';
import { importSourceAssertionActionApiLive } from '../../api/import-source-assertion-action-server.ts';
import { provisionSourceStockItemActionApiLive } from '../../api/provision-source-stock-item-action-server.ts';
import { selectInventoryBackendActionApiLive } from '../../api/select-inventory-backend-action-server.ts';
import { sourceStockPositionResolutionReadApiLive } from '../../api/source-stock-position-resolution-read-server.ts';
import { inventoryApi } from '../../shared/api.ts';
import {
  CorrectCatalogToStockBindingPayloadSchema,
  CorrectCatalogToStockBindingResultSchema,
} from '../../shared/actions/correct-catalog-to-stock-binding.ts';
import {
  CreateStockLocationPayloadSchema,
  CreateStockLocationResultSchema,
} from '../../shared/actions/create-stock-location.ts';
import {
  DefineSourceProvisioningPolicyPayloadSchema,
  DefineSourceProvisioningPolicyResultSchema,
} from '../../shared/actions/define-source-provisioning-policy.ts';
import { ImportSourceAssertionResultSchema } from '../../shared/actions/import-source-assertion.ts';
import { ProvisionSourceStockItemResultSchema } from '../../shared/actions/provision-source-stock-item.ts';
import { SelectInventoryBackendPayloadSchema } from '../../shared/actions/select-inventory-backend.ts';
import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '../../shared/apis/source-stock-position-resolution.ts';
import { ProvisionSourceStockItemPayloadSchema } from '../../shared/domain/source-provisioning.ts';
import { InventorySourceAssertionProposalSchema } from '../../shared/domain/inventory-source-assertion.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { inventoryRegistration } from '../../vertical.registration.ts';
import { correctCatalogToStockBindingAction } from '../../src/actions/correct-catalog-to-stock-binding.action.ts';
import { createStockLocationAction } from '../../src/actions/create-stock-location.action.ts';
import { defineSourceProvisioningPolicyAction } from '../../src/actions/define-source-provisioning-policy.action.ts';
import { importSourceAssertionAction } from '../../src/actions/import-source-assertion.action.ts';
import { provisionSourceStockItemAction } from '../../src/actions/provision-source-stock-item.action.ts';
import { selectInventoryBackendAction } from '../../src/actions/select-inventory-backend.action.ts';
import { executeCorrectCatalogToStockBindingWithAuthorization } from '../../src/api/correct-catalog-to-stock-binding-action-client.ts';
import { executeCreateStockLocationWithAuthorization } from '../../src/api/create-stock-location-action-client.ts';
import { executeDefineSourceProvisioningPolicyWithAuthorization } from '../../src/api/define-source-provisioning-policy-action-client.ts';
import { executeImportSourceAssertionWithAuthorization } from '../../src/api/import-source-assertion-action-client.ts';
import { executeProvisionSourceStockItemWithAuthorization } from '../../src/api/provision-source-stock-item-action-client.ts';
import { executeSelectInventoryBackendWithAuthorization } from '../../src/api/select-inventory-backend-action-client.ts';
import { executeSourceStockPositionResolutionWithAuthorization } from '../../src/api/source-stock-position-resolution-client.ts';
import { inventorySourceAssertions } from '../../src/database/schema.ts';
import { importSourceAssertionOwnerAuthorizationOverlayLive } from '../../src/persistence/import-source-assertion-owner-authorization.ts';
import { makeDrizzleStockItemRepository } from '../../src/persistence/stock-item-repository.ts';
import { requireExecutionResult } from '../support/action-execution-result.ts';
import { sourceImportCompositionFixture } from '../support/source-import-composition.fixture.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const shifted = (instant: string, milliseconds: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(instant), { milliseconds }));

it.live('a Stock Item retired by a Binding replacement takes no observation from its retirement on', () =>
  Effect.gen(function* retiredStockItemImport() {
    const composition = yield* sourceImportCompositionFixture;
    const { connections } = yield* makeIsolatedNativeDatabaseFixture({
      compositionSnapshot: composition,
      mode: 'schema-only',
      purpose: 'implementation-1134-inventory-source-import-receipt',
    });
    const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
    const fixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        access: 'allowed',
        actionKeys: [
          correctCatalogToStockBindingAction,
          createStockLocationAction,
          defineSourceProvisioningPolicyAction,
          importSourceAssertionAction,
          provisionSourceStockItemAction,
          selectInventoryBackendAction,
        ].map((action) => action.descriptor.actionKey),
        adminConnectionString: Redacted.make(connections.admin.connectionString),
        allowedAudiences: ['inventory'],
        applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition)),
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        compositionRevision: composition.composition.revision,
        expectedDeployment: ultramodernApiMarker,
        moduleKeys: ['commerce.inventory'],
        ownerRegistration: inventoryRegistration,
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (value) => value.close().pipe(Effect.orDie),
    );
    const ownerRuntimeLayer = fixture.layer.pipe(Layer.provide(importSourceAssertionOwnerAuthorizationOverlayLive));
    const { tenantId } = fixture;
    const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
    const kid = 'inventory-retired-item';
    const tokenIssuer = 'https://disposable-shell.ontos.test';
    const jwks = JSON.stringify({
      keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
    });
    const authorization = Effect.fn('RetiredItemTest.authorization')(function* authorization() {
      const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({
          aud: 'inventory',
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
      return `Bearer ${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
    });
    const api = HttpApi.make('InventoryApi')
      .add(inventoryApi.groups.correctCatalogToStockBindingAction)
      .add(inventoryApi.groups.createStockLocationAction)
      .add(inventoryApi.groups.defineSourceProvisioningPolicyAction)
      .add(inventoryApi.groups.importSourceAssertionAction)
      .add(inventoryApi.groups.provisionSourceStockItemAction)
      .add(inventoryApi.groups.selectInventoryBackendAction)
      .add(inventoryApi.groups.sourceStockPositionResolution);
    const handlers = Layer.mergeAll(
      correctCatalogToStockBindingActionApiLive,
      createStockLocationActionApiLive,
      defineSourceProvisioningPolicyActionApiLive,
      importSourceAssertionActionApiLive,
      provisionSourceStockItemActionApiLive,
      selectInventoryBackendActionApiLive,
      sourceStockPositionResolutionReadApiLive,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          ActionPrincipalVerifierLive,
          makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
        ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
      ),
      // Only redemption storage is substituted.
      Layer.provide(Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void })),
      Layer.provide(ownerRuntimeLayer),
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
            Layer.provideMerge(ownerRuntimeLayer),
            Layer.provide(HttpServer.layerServices),
            Layer.provide(NodeCrypto.layer),
          ),
          { disableLogger: true },
        ),
      ),
      (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
    );
    const nativeFetch: typeof fetch = (input, init) => app.handler(new Request(input, init), emptyContext);
    const options = Effect.fn('RetiredItemTest.options')(function* options(key?: string) {
      return {
        baseUrl: 'https://inventory.ontos.test',
        compositionRevision: composition.composition.revision,
        idempotencyKey: key ?? (yield* nextId),
      };
    });
    const run = <Result, Failure, Requirements>(effect: Effect.Effect<Result, Failure, Requirements>) =>
      effect.pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));

    // Public setup: backend, Location, policy, then one provisioned ERP item.
    const customerConfigurationId = `retired-item-${yield* nextId}`;
    const issuer = { backendId: 'erp-retired-item', backendKind: 'external_business_system' } as const;
    const unitRef = {
      moduleId: 'commerce.catalog',
      resourceId: yield* nextId,
      resourceType: 'commerce.catalog.product-unit',
      tenantId,
    } as const;
    const selected = yield* run(
      executeSelectInventoryBackendWithAuthorization(
        yield* Schema.decodeUnknownEffect(SelectInventoryBackendPayloadSchema)({
          authorizationTargetRef: {
            moduleId: 'commerce.inventory',
            resourceId: yield* nextId,
            resourceType: 'commerce.inventory.inventory-backend-configuration',
            tenantId,
          },
          customerConfigurationId,
          selection: {
            backend: issuer.backendKind,
            backendId: issuer.backendId,
            exactReservationCapability: 'UNSUPPORTED',
            stockCorrectionCapability: 'UNSUPPORTED',
          },
        }),
        yield* authorization(),
        yield* nextId,
        yield* options(),
      ),
    );
    assert('outcome' in selected && selected.outcome === 'SELECTED');
    const { stockLocation } = yield* run(
      requireExecutionResult(
        CreateStockLocationResultSchema,
        executeCreateStockLocationWithAuthorization(
          yield* Schema.decodeUnknownEffect(CreateStockLocationPayloadSchema)({
            displayName: 'Retired item warehouse',
            operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: ['erp-site:retired-item'] },
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
    const locations = [{ locationKey: 'WH-MAIN', stockLocationRef: stockLocation.ref }];
    const terms = {
      customerConfigurationId,
      externalScope: 'erp-company:main',
      locations,
      namespace: 'erp-stock',
      unitRef,
    };
    const defined = yield* run(
      requireExecutionResult(
        DefineSourceProvisioningPolicyResultSchema,
        executeDefineSourceProvisioningPolicyWithAuthorization(
          yield* Schema.decodeUnknownEffect(DefineSourceProvisioningPolicyPayloadSchema)({
            ...terms,
            ownerConfigurationRef: {
              moduleId: 'commerce.inventory',
              resourceId: selected.configuration.configurationId,
              resourceType: 'commerce.inventory.inventory-backend-configuration',
              tenantId,
            },
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
    const catalogProductId = yield* nextId;
    const catalogVariantId = yield* nextId;
    const catalogSelection = {
      productRef: {
        moduleId: 'commerce.catalog',
        resourceId: catalogProductId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
      variantRef: {
        moduleId: 'commerce.catalog',
        resourceId: catalogVariantId,
        resourceType: 'commerce.catalog.variant',
        tenantId,
      },
    };
    const exactSelectionMeaning = { id: `catalog-variant:${catalogVariantId}`, kind: 'PRODUCT_VARIANT' };
    const provisioned = yield* run(
      requireExecutionResult(
        ProvisionSourceStockItemResultSchema,
        executeProvisionSourceStockItemWithAuthorization(
          yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
            catalogSelection,
            exactSelectionMeaning,
            expectedPolicy: { ...terms, issuer },
            itemKey: 'SKU-1',
            policyRef: defined.policy.policyRef,
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
    const [position] = provisioned.positions;
    assert(position !== undefined);

    const resolvePosition = Effect.fn('RetiredItemTest.resolve')(function* resolvePosition() {
      return yield* run(
        executeSourceStockPositionResolutionWithAuthorization(
          yield* Schema.decodeUnknownEffect(SourceStockPositionResolutionRequestSchema)({
            customerConfigurationId,
            externalScope: terms.externalScope,
            issuer,
            itemKey: 'SKU-1',
            locationKey: 'WH-MAIN',
            namespace: terms.namespace,
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      );
    });
    const externalKey = (identifierKind: 'ITEM' | 'LOCATION', externalValue: string) => ({
      customerConfigurationId,
      externalScope: terms.externalScope,
      externalValue,
      identifierKind,
      issuer,
      namespace: terms.namespace,
      tenantId,
    });
    let revision = 0;
    const proposal = Effect.fn('RetiredItemTest.proposal')(function* proposal(businessObservedAt: string) {
      revision += 1;
      return yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
        assertionId: yield* nextId,
        businessObservedAt,
        coverage: [],
        customerConfigurationId,
        factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
        issuer,
        itemExternalKey: externalKey('ITEM', 'SKU-1'),
        locationExternalKey: externalKey('LOCATION', 'WH-MAIN'),
        orderingEvidence: { _tag: 'SOURCE_REVISION', revision: String(revision) },
        ownerEvidenceRef: `erp:snapshot:${revision}`,
        positionRef: position.positionRef,
        quantity: { amount: '5', unitRef },
        receivedAt: businessObservedAt,
        sourceReference: `erp:snapshot:${revision}`,
      });
    });
    const importOne = Effect.fn('RetiredItemTest.import')(function* importOne(
      item: typeof InventorySourceAssertionProposalSchema.Type,
      key?: string,
      skipUnchangedQuantity = false,
    ) {
      return yield* run(
        requireExecutionResult(
          ImportSourceAssertionResultSchema,
          executeImportSourceAssertionWithAuthorization(
            { authorizationTargetRef: item.positionRef, items: [item], skipUnchangedQuantity },
            yield* authorization(),
            yield* nextId,
            yield* options(key),
          ),
        ),
      );
    });

    // While the Item is current: preflight resolves it and one observation is accepted.
    const resolved = yield* resolvePosition();
    assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[0])(resolved));
    expect(resolved.positionRef).toEqual(position.positionRef);
    const original = yield* proposal(DateTime.formatIso(yield* DateTime.now));
    const originalKey = yield* nextId;
    const accepted = yield* importOne(original, originalKey);
    expect(accepted.items).toMatchObject([{ status: 'ACCEPTED' }]);
    // The same quantity with new ordering evidence writes no observation; another quantity is written.
    const storedAssertions = fixture
      .prepareOwner((transaction) => transaction.select().from(inventorySourceAssertions))
      .pipe(Effect.provide(ownerRuntimeLayer));
    const resent = yield* proposal(DateTime.formatIso(yield* DateTime.now));
    expect((yield* importOne(resent, undefined, true)).items).toMatchObject([
      { duplicateOfAssertionId: original.assertionId, reason: 'UNCHANGED_QUANTITY', status: 'DUPLICATE' },
    ]);
    expect(yield* storedAssertions).toHaveLength(1);
    const changed = yield* proposal(DateTime.formatIso(yield* DateTime.now));
    const seven = yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
      ...changed,
      quantity: { amount: '7', unitRef },
    });
    expect((yield* importOne(seven, undefined, true)).items).toMatchObject([{ status: 'ACCEPTED' }]);
    expect(yield* storedAssertions).toHaveLength(2);

    // Prepared while current, sent only after the replacement.
    const prepared = yield* proposal(DateTime.formatIso(yield* DateTime.now));
    yield* Effect.sleep(Duration.millis(20));

    const replacement = yield* run(
      requireExecutionResult(
        CorrectCatalogToStockBindingResultSchema,
        executeCorrectCatalogToStockBindingWithAuthorization(
          yield* Schema.decodeUnknownEffect(CorrectCatalogToStockBindingPayloadSchema)({
            bindingRef: provisioned.binding.ref,
            candidate: {
              _tag: 'REPLACE_CURRENT_STOCK_ITEM',
              catalogSelection,
              exactSelectionMeaning,
              expectedBindingRevision: 1,
              expectedStockItemRef: provisioned.stockItem.ref,
              expectedStockItemRevision: 1,
            },
            evidence: { authority: 'INVENTORY_BINDING_OWNER', ownerEvidenceRef: 'retired-item:replacement' },
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
    const retired = yield* fixture
      .prepareOwner((transaction) =>
        makeDrizzleStockItemRepository(transaction).findById(tenantId, provisioned.stockItem.ref.resourceId),
      )
      .pipe(Effect.provide(ownerRuntimeLayer));
    assert(Option.isSome(retired) && retired.value.retiredAt !== null);
    const { retiredAt } = retired.value;
    expect(replacement.stockItemRef).not.toEqual(provisioned.stockItem.ref);
    expect(replacement.effectiveFrom).toBe(retiredAt);

    // From the retirement instant on, the retired Item takes no observation.
    const rejected = { reason: 'STOCK_ITEM_RETIRED', status: 'REJECTED' };
    expect((yield* importOne(yield* proposal(retiredAt))).items).toMatchObject([rejected]);
    expect((yield* importOne(yield* proposal(shifted(retiredAt, 1)))).items).toMatchObject([rejected]);
    // As of an instant before it, the observation still describes the then-current Item.
    expect((yield* importOne(prepared)).items).toMatchObject([{ status: 'ACCEPTED' }]);
    expect((yield* importOne(yield* proposal(shifted(retiredAt, -1)))).items).toMatchObject([{ status: 'ACCEPTED' }]);
    // What was accepted before the retirement keeps its answer.
    expect(yield* importOne(original, originalKey)).toEqual(accepted);
    expect((yield* importOne(original)).items).toMatchObject([{ status: 'DUPLICATE' }]);
    // A new batch learns that the Item is retired, not that it is still being provisioned.
    const unresolved = yield* resolvePosition();
    assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[1])(unresolved));
    expect(unresolved.reason).toBe('STOCK_ITEM_RETIRED');
  }).pipe(Effect.provide(NodeCrypto.layer), Effect.provide(NodeServices.layer)),
);
