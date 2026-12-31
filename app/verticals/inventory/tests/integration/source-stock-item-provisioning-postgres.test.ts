import { getReadServiceFactory } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { CatalogVariantOnHandPageRequestSchema } from '../../shared/apis/catalog-variant-on-hand-page.ts';
import { readCatalogVariantOnHandPage } from '../../src/services/catalog-variant-on-hand-page.service.ts';
import { catalogVariantOnHandPageRead } from '../../src/api/catalog-variant-on-hand-page.read.ts';
import { findStockItemsByIds } from '../../src/persistence/stock-item-repository.ts';
import { readLatestSourceAssertions } from '../../src/persistence/source-on-hand-evidence-repository.ts';
import { inventorySourceImportService } from '../../src/services/inventory-source-import.service.ts';
import { inventorySourceConflictPersistenceForScope } from '../../src/persistence/inventory-source-conflict-repository.ts';
import { InventorySourceImportActionInvocationIdSchema } from '../../shared/domain/inventory-source-import-outcome.ts';
import { InventorySourceAssertionProposalSchema } from '../../shared/domain/inventory-source-assertion.ts';
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  ActionAuthorizationPreflightDatabaseLive,
  defineDatabaseIdentityEnrollment,
  findPostgresFailure,
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  makeActiveApplicationCompositionService,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { eq } from 'drizzle-orm';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Order,
  Redacted,
  Result,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { createStockLocationActionApiLive } from '../../api/create-stock-location-action-server.ts';
import { defineSourceProvisioningPolicyActionApiLive } from '../../api/define-source-provisioning-policy-action-server.ts';
import { provisionSourceStockItemActionApiLive } from '../../api/provision-source-stock-item-action-server.ts';
import { provisionSourceStockItemsBulkActionApiLive } from '../../api/provision-source-stock-items-bulk-action-server.ts';
import { selectInventoryBackendActionApiLive } from '../../api/select-inventory-backend-action-server.ts';
import { sourceStockItemProvisioningReceiptReadApiLive } from '../../api/source-stock-item-provisioning-receipt-read-server.ts';
import { sourceStockPositionResolutionReadApiLive } from '../../api/source-stock-position-resolution-read-server.ts';
import {
  CreateStockLocationPayloadSchema,
  CreateStockLocationResultSchema,
} from '../../shared/actions/create-stock-location.ts';
import {
  DefineSourceProvisioningPolicyPayloadSchema,
  DefineSourceProvisioningPolicyResultSchema,
} from '../../shared/actions/define-source-provisioning-policy.ts';
import { ProvisionSourceStockItemResultSchema } from '../../shared/actions/provision-source-stock-item.ts';
import {
  ProvisionSourceStockItemsBulkPayloadSchema,
  ProvisionSourceStockItemsBulkResultSchema,
} from '../../shared/actions/provision-source-stock-items-bulk.ts';
import { SelectInventoryBackendPayloadSchema } from '../../shared/actions/select-inventory-backend.ts';
import { inventoryApi } from '../../shared/api.ts';
import {
  DefineSourceProvisioningPolicyActionIneligibleProblemSchema,
  DefineSourceProvisioningPolicyActionInvalidProblemSchema,
} from '../../shared/apis/define-source-provisioning-policy-action.ts';
import {
  ProvisionSourceStockItemActionForbiddenProblemSchema,
  ProvisionSourceStockItemActionConflictProblemSchema,
  ProvisionSourceStockItemActionIneligibleProblemSchema,
  ProvisionSourceStockItemActionInvalidProblemSchema,
  ProvisionSourceStockItemActionCommitIndeterminateProblemSchema,
} from '../../shared/apis/provision-source-stock-item-action.ts';
import {
  ProvisionSourceStockItemsBulkActionConflictProblemSchema,
  ProvisionSourceStockItemsBulkActionUnavailableProblemSchema,
} from '../../shared/apis/provision-source-stock-items-bulk-action.ts';
import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '../../shared/apis/source-stock-position-resolution.ts';
import { ExternalStockKeySchema } from '../../shared/domain/external-stock-correlation.ts';
import { StockItemSavepointsLive } from '../../src/services/stock-item-savepoints.service.ts';
import { ExternalStockCorrelationLifecycle } from '../../src/services/external-stock-correlation-lifecycle.service.ts';
import { SourceStockItemProvisioningReceiptResponseSchema } from '../../shared/apis/source-stock-item-provisioning-receipt.ts';
import {
  ProvisionSourceStockItemPayloadSchema,
  SourceStockItemProvisioningInvocationIdSchema,
} from '../../shared/domain/source-provisioning.ts';
import { endStockPosition } from '../../shared/domain/stock-position.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { stockPositionPersistenceForScope } from '../../src/persistence/stock-position-repository.ts';
import { createStockLocationAction } from '../../src/actions/create-stock-location.action.ts';
import { defineSourceProvisioningPolicyAction } from '../../src/actions/define-source-provisioning-policy.action.ts';
import {
  provisionSourceStockItemAction,
  sourceProvisioningPorts,
} from '../../src/actions/provision-source-stock-item.action.ts';
import { provisionSourceStockItemsBulkAction } from '../../src/actions/provision-source-stock-items-bulk.action.ts';
import { selectInventoryBackendAction } from '../../src/actions/select-inventory-backend.action.ts';
import { executeCreateStockLocationWithAuthorization } from '../../src/api/create-stock-location-action-client.ts';
import { executeDefineSourceProvisioningPolicyWithAuthorization } from '../../src/api/define-source-provisioning-policy-action-client.ts';
import { executeProvisionSourceStockItemWithAuthorization } from '../../src/api/provision-source-stock-item-action-client.ts';
import { executeProvisionSourceStockItemsBulkWithAuthorization } from '../../src/api/provision-source-stock-items-bulk-action-client.ts';
import { executeSelectInventoryBackendWithAuthorization } from '../../src/api/select-inventory-backend-action-client.ts';
import { executeSourceStockItemProvisioningReceiptWithAuthorization } from '../../src/api/source-stock-item-provisioning-receipt-client.ts';
import { executeSourceStockPositionResolutionWithAuthorization } from '../../src/api/source-stock-position-resolution-client.ts';
import {
  inventoryCatalogToStockBindings,
  inventoryObligationAllocations,
  inventoryObligations,
  inventoryObligationRequirements,
  inventoryExternalStockCorrelations,
  inventoryStockItems,
  inventoryStockPositions,
  inventorySourceProvisioningPolicies,
  inventorySourceProvisioningPolicyLocations,
  inventorySourceStockItemProvisionings,
} from '../../src/database/schema.ts';
import { externalStockCorrelationPersistenceForScope } from '../../src/persistence/external-stock-correlation-repository.ts';
import { importSourceAssertionOwnerAuthorizationOverlayLive } from '../../src/persistence/import-source-assertion-owner-authorization.ts';
import { inventoryRegistration } from '../../vertical.registration.ts';
import { requireExecutionResult } from '../support/action-execution-result.ts';
import { sourceImportCompositionFixture } from '../support/source-import-composition.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());

/** Catalog-owned inputs this Inventory test does not run Catalog for; Inventory retains them as given. */
const CATALOG_PRODUCT_UNIT_ID = 'c47a1001-0000-4000-8000-000000000011';
const CATALOG_PRODUCT_ID = 'c47a1001-0000-4000-8000-000000000012';
const CATALOG_VARIANT_ID = 'c47a1001-0000-4000-8000-000000000013';

const sourceStockItemProvisioningScenario = Effect.gen(function* sourceStockItemProvisioning() {
  const composition = yield* sourceImportCompositionFixture;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: composition,
    mode: 'schema-only',
    purpose: 'implementation-1134-inventory-source-import-receipt',
  });
  const { connections } = isolated;
  const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys: [
        selectInventoryBackendAction.descriptor.actionKey,
        createStockLocationAction.descriptor.actionKey,
        defineSourceProvisioningPolicyAction.descriptor.actionKey,
        provisionSourceStockItemAction.descriptor.actionKey,
        provisionSourceStockItemsBulkAction.descriptor.actionKey,
      ],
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
  const ownerRuntime = yield* Layer.build(
    // The production composition: the savepoints run on the database the Action runtime holds its transaction on.
    StockItemSavepointsLive.pipe(
      Layer.provide(ActionAuthorizationPreflightDatabaseLive),
      Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
      Layer.provideMerge(fixture.layer.pipe(Layer.provide(importSourceAssertionOwnerAuthorizationOverlayLive))),
    ),
  );
  const { tenantId } = fixture;

  const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
  const kid = 'inventory-source-provisioning';
  const tokenIssuer = 'https://disposable-shell.ontos.test';
  const jwks = JSON.stringify({
    keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
  });
  const authorization = Effect.fn('SourceProvisioningTest.authorization')(function* authorization(
    selectedTenantId?: string,
  ) {
    const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        aud: 'inventory',
        compositionRevision: composition.composition.revision,
        exp: now + 300,
        iat: now,
        iss: tokenIssuer,
        jti: yield* nextId,
        principal:
          selectedTenantId === undefined
            ? fixture.manager
            : { ...fixture.manager, legalEntityId: fixture.legalEntityId, tenantId: selectedTenantId },
        sub: fixture.manager.principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      }),
    ).toString('base64url');
    const content = `${header}.${payload}`;
    return `Bearer ${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
  });
  // Inventory's production default is still unconfigured. This test substitutes only redemption storage.
  const redeemed = new Set<string>();
  const redemption = Layer.succeed(GatewayAssertionRedemptionService, {
    consume: ({ jti }) =>
      Effect.suspend(() => {
        if (redeemed.has(jti)) {
          return Effect.fail(new GatewayAssertionReplayError({ reason: 'Bearer assertion was already redeemed' }));
        }
        redeemed.add(jti);
        return Effect.void;
      }),
  });
  const api = HttpApi.make('InventoryApi')
    .add(inventoryApi.groups.selectInventoryBackendAction)
    .add(inventoryApi.groups.createStockLocationAction)
    .add(inventoryApi.groups.defineSourceProvisioningPolicyAction)
    .add(inventoryApi.groups.provisionSourceStockItemAction)
    .add(inventoryApi.groups.provisionSourceStockItemsBulkAction)
    .add(inventoryApi.groups.sourceStockItemProvisioningReceipt)
    .add(inventoryApi.groups.sourceStockPositionResolution);
  const handlers = Layer.mergeAll(
    selectInventoryBackendActionApiLive,
    createStockLocationActionApiLive,
    defineSourceProvisioningPolicyActionApiLive,
    provisionSourceStockItemActionApiLive,
    provisionSourceStockItemsBulkActionApiLive,
    sourceStockItemProvisioningReceiptReadApiLive,
    sourceStockPositionResolutionReadApiLive,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ActionPrincipalVerifierLive,
        makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
      ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.provide(redemption),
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
          Layer.provideMerge(Layer.succeedContext(ownerRuntime)),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeCrypto.layer),
        ),
        { disableLogger: true },
      ),
    ),
    (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
  );
  const nativeFetch: typeof fetch = (input, init) => app.handler(new Request(input, init), emptyContext);
  const options = Effect.fn('SourceProvisioningTest.options')(function* options() {
    return {
      baseUrl: 'https://inventory.ontos.test',
      compositionRevision: composition.composition.revision,
      idempotencyKey: yield* nextId,
    };
  });
  const run = <Result, Failure, Requirements>(effect: Effect.Effect<Result, Failure, Requirements>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));

  // The Customer Configuration selects the customer's ERP as its one Inventory Backend.
  const customerConfigurationId = `source-provisioning-${yield* nextId}`;
  const issuer = { backendId: 'erp-source-provisioning', backendKind: 'external_business_system' } as const;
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
          exactReservationCapability: 'SUPPORTED',
          stockCorrectionCapability: 'UNSUPPORTED',
        },
      }),
      yield* authorization(),
      yield* nextId,
      yield* options(),
    ),
  );
  assert('outcome' in selected && selected.outcome === 'SELECTED');
  const { configuration } = selected;
  const createLocation = Effect.fn('SourceProvisioningTest.createLocation')(function* createLocation(
    displayName: string,
  ) {
    const { stockLocation } = yield* run(
      requireExecutionResult(
        CreateStockLocationResultSchema,
        executeCreateStockLocationWithAuthorization(
          yield* Schema.decodeUnknownEffect(CreateStockLocationPayloadSchema)({
            displayName,
            operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [`erp-site:${displayName}`] },
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
    return stockLocation;
  });
  const warehouse = yield* createLocation('ERP main warehouse');
  const outlet = yield* createLocation('ERP outlet');
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: CATALOG_PRODUCT_UNIT_ID,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  } as const;
  const ownerConfigurationRef = {
    moduleId: 'commerce.inventory',
    resourceId: configuration.configurationId,
    resourceType: 'commerce.inventory.inventory-backend-configuration',
    tenantId,
  } as const;
  const metre = { ...unitRef, resourceId: yield* nextId };
  const sheet = { ...unitRef, resourceId: yield* nextId };
  const definePolicy = Effect.fn('SourceProvisioningTest.definePolicy')(function* definePolicy(
    locations: readonly { readonly locationKey: string; readonly stockLocationRef: unknown }[],
  ) {
    return yield* run(
      requireExecutionResult(
        DefineSourceProvisioningPolicyResultSchema,
        executeDefineSourceProvisioningPolicyWithAuthorization(
          yield* Schema.decodeUnknownEffect(DefineSourceProvisioningPolicyPayloadSchema)({
            additionalUnits: [
              { code: 'm', divisible: true, unitRef: metre },
              { code: 'tab', divisible: false, unitRef: sheet },
            ],
            customerConfigurationId,
            externalScope: 'erp-company:main',
            locations,
            namespace: 'erp-stock',
            ownerConfigurationRef,
            unitRef,
          }),
          yield* authorization(),
          yield* nextId,
          yield* options(),
        ),
      ),
    );
  });

  const policyAndLocationRows = () =>
    fixture
      .prepareOwner((transaction) =>
        Effect.all({
          correlations: transaction
            .select()
            .from(inventoryExternalStockCorrelations)
            .orderBy(inventoryExternalStockCorrelations.correlationId),
          policies: transaction
            .select()
            .from(inventorySourceProvisioningPolicies)
            .orderBy(inventorySourceProvisioningPolicies.policyId),
        }),
      )
      .pipe(Effect.provideContext(ownerRuntime));
  const beforeUnknownLocation = yield* policyAndLocationRows();
  // Check rollback before another definition could adopt a leaked LOCATION correlation.
  const unknownLocation = yield* definePolicy([
    { locationKey: 'WH-MAIN', stockLocationRef: warehouse.ref },
    {
      locationKey: 'WH-UNKNOWN',
      stockLocationRef: { ...warehouse.ref, resourceId: yield* nextId },
    },
  ]).pipe(Effect.flip);
  assert(Schema.is(DefineSourceProvisioningPolicyActionIneligibleProblemSchema)(unknownLocation));
  expect(unknownLocation.reason).toBe('STOCK_LOCATION_NOT_FOUND');
  expect(yield* policyAndLocationRows()).toEqual(beforeUnknownLocation);

  // The one-time policy: two allowed locations with their ERP keys.
  const locations = [
    { locationKey: 'WH-MAIN', stockLocationRef: warehouse.ref },
    { locationKey: 'WH-OUTLET', stockLocationRef: outlet.ref },
  ];
  // PostgreSQL lowercases UUIDs: reject noncanonical input before it can create a non-replayable policy.
  for (const attempt of [1, 2]) {
    const request = new Request('https://inventory.ontos.test/inventory/actions/define-source-provisioning-policy', {
      body: JSON.stringify({
        customerConfigurationId,
        externalScope: 'erp-company:main',
        locations,
        namespace: 'erp-stock',
        ownerConfigurationRef,
        unitRef: { ...unitRef, resourceId: CATALOG_PRODUCT_UNIT_ID.toUpperCase() },
      }),
      headers: {
        authorization: yield* authorization(),
        'content-type': 'application/json',
        'idempotency-key': yield* nextId,
        'x-correlation-id': yield* nextId,
      },
      method: 'POST',
    });
    const response = yield* Effect.promise(() => nativeFetch(request));
    expect({ attempt, status: response.status }).toEqual({ attempt, status: 400 });
    yield* Schema.decodeUnknownEffect(DefineSourceProvisioningPolicyActionInvalidProblemSchema)(
      yield* Effect.promise(() => response.json()),
    );
  }
  const policyRace = yield* Effect.all([definePolicy(locations), definePolicy(locations)], { concurrency: 2 });
  expect(
    EffectArray.sort(
      policyRace.map(({ outcome }) => outcome),
      Order.String,
    ),
  ).toEqual(['DEFINED', 'EXACT_REPLAY']);
  const [defined] = policyRace;
  assert(defined !== undefined);
  expect(yield* definePolicy(EffectArray.reverse(locations))).toEqual({
    outcome: 'EXACT_REPLAY',
    policy: defined.policy,
  });

  // One ERP item, provisioned twice under two idempotency keys.
  const input = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    catalogSelection: {
      productRef: {
        moduleId: 'commerce.catalog',
        resourceId: CATALOG_PRODUCT_ID,
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
      variantRef: {
        moduleId: 'commerce.catalog',
        resourceId: CATALOG_VARIANT_ID,
        resourceType: 'commerce.catalog.variant',
        tenantId,
      },
    },
    exactSelectionMeaning: { id: `catalog-variant:${CATALOG_VARIANT_ID}`, kind: 'PRODUCT_VARIANT' },
    expectedPolicy: {
      customerConfigurationId,
      externalScope: 'erp-company:main',
      issuer,
      locations,
      namespace: 'erp-stock',
      unitRef,
    },
    itemKey: 'SKU-1',
    policyRef: defined.policy.policyRef,
  });
  const noncanonicalPolicyRequest = new Request(
    'https://inventory.ontos.test/inventory/actions/provision-source-stock-item',
    {
      body: JSON.stringify({
        ...input,
        policyRef: { ...input.policyRef, resourceId: 'ABCDEF01-2345-4678-9ABC-DEF012345678' },
      }),
      headers: {
        authorization: yield* authorization(),
        'content-type': 'application/json',
        'idempotency-key': yield* nextId,
        'x-correlation-id': yield* nextId,
      },
      method: 'POST',
    },
  );
  const invalidPolicy = yield* Effect.promise(() => nativeFetch(noncanonicalPolicyRequest));
  expect(invalidPolicy.status).toBe(400);
  yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemActionInvalidProblemSchema)(
    yield* Effect.promise(() => invalidPolicy.json()),
  );
  const provision = Effect.fn('SourceProvisioningTest.provision')(function* provision(candidate = input, key?: string) {
    const executionOptions = yield* options();
    return yield* run(
      requireExecutionResult(
        ProvisionSourceStockItemResultSchema,
        executeProvisionSourceStockItemWithAuthorization(
          candidate,
          yield* authorization(),
          yield* nextId,
          key === undefined ? executionOptions : { ...executionOptions, idempotencyKey: key },
        ),
      ),
    );
  });
  const keys = [yield* nextId, yield* nextId];
  const race = yield* Effect.all(
    keys.map((key) => provision(input, key)),
    { concurrency: 2 },
  );
  const firstIndex = race.findIndex(({ stockItem }) => stockItem.disposition === 'ESTABLISHED');
  const first = race[firstIndex];
  const second = race[1 - firstIndex];
  assert(first !== undefined && second !== undefined);
  const reorderedInput = {
    ...input,
    expectedPolicy: { ...input.expectedPolicy, locations: EffectArray.reverse(input.expectedPolicy.locations) },
  };
  expect(yield* provision(reorderedInput, keys[firstIndex])).toEqual(first);
  const divergentInvocation = yield* provision(
    {
      ...input,
      itemKey: yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema.fields.itemKey)('SKU-OTHER'),
    },
    keys[firstIndex],
  ).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionConflictProblemSchema)(divergentInvocation));
  expect(divergentInvocation.code).toBe('action_request_hash_conflict');
  expect(first.stockItem.disposition).toBe('ESTABLISHED');
  expect(first.positions.map(({ disposition, locationKey }) => [locationKey, disposition])).toEqual([
    ['WH-MAIN', 'ESTABLISHED'],
    ['WH-OUTLET', 'ESTABLISHED'],
  ]);
  expect(second.stockItem.ref).toEqual(first.stockItem.ref);
  expect(second.binding.ref).toEqual(first.binding.ref);
  expect(second.itemCorrelation.ref).toEqual(first.itemCorrelation.ref);
  expect(second.positions.map(({ positionRef }) => positionRef)).toEqual(
    first.positions.map(({ positionRef }) => positionRef),
  );
  expect(
    [second.stockItem, second.binding, second.itemCorrelation, ...second.positions].every(
      ({ disposition }) => disposition === 'ADOPTED',
    ),
  ).toBe(true);

  // The database holds one Item, one binding, one ITEM correlation and exactly one Position per location.
  const stored = yield* fixture
    .prepareOwner((transaction) =>
      Effect.all({
        bindings: transaction
          .select({ id: inventoryCatalogToStockBindings.bindingId })
          .from(inventoryCatalogToStockBindings)
          .where(eq(inventoryCatalogToStockBindings.tenantId, tenantId)),
        correlations: transaction
          .select({ kind: inventoryExternalStockCorrelations.identifierKind })
          .from(inventoryExternalStockCorrelations)
          .where(eq(inventoryExternalStockCorrelations.tenantId, tenantId)),
        items: transaction
          .select({ id: inventoryStockItems.stockItemId })
          .from(inventoryStockItems)
          .where(eq(inventoryStockItems.tenantId, tenantId)),
        positions: transaction
          .select({ location: inventoryStockPositions.stockLocationId })
          .from(inventoryStockPositions)
          .where(eq(inventoryStockPositions.tenantId, tenantId)),
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime));
  expect(stored.items).toEqual([{ id: first.stockItem.ref.resourceId }]);
  expect(stored.bindings).toEqual([{ id: first.binding.ref.resourceId }]);
  expect(
    EffectArray.sort(
      stored.correlations.map(({ kind }) => kind),
      Order.String,
    ),
  ).toEqual(['ITEM', 'LOCATION', 'LOCATION']);
  expect(
    EffectArray.sort(
      stored.positions.map(({ location }) => location),
      Order.String,
    ),
  ).toEqual(EffectArray.sort([warehouse.ref.resourceId, outlet.ref.resourceId], Order.String));

  const observe = () =>
    fixture
      .prepareOwner((transaction) =>
        Effect.all({
          allowed: transaction
            .select()
            .from(inventorySourceProvisioningPolicyLocations)
            .orderBy(inventorySourceProvisioningPolicyLocations.locationKey),
          bindings: transaction
            .select()
            .from(inventoryCatalogToStockBindings)
            .orderBy(inventoryCatalogToStockBindings.bindingId),
          correlations: transaction
            .select()
            .from(inventoryExternalStockCorrelations)
            .orderBy(inventoryExternalStockCorrelations.correlationId),
          items: transaction.select().from(inventoryStockItems).orderBy(inventoryStockItems.stockItemId),
          policies: transaction
            .select()
            .from(inventorySourceProvisioningPolicies)
            .orderBy(inventorySourceProvisioningPolicies.policyId),
          positions: transaction
            .select()
            .from(inventoryStockPositions)
            .orderBy(inventoryStockPositions.stockPositionId),
          receipts: transaction
            .select()
            .from(inventorySourceStockItemProvisionings)
            .orderBy(inventorySourceStockItemProvisionings.actionInvocationId),
        }),
      )
      .pipe(Effect.provideContext(ownerRuntime));
  const baseline = yield* observe();
  for (const terms of [
    { ...input.expectedPolicy, issuer: { ...issuer, backendId: 'different-erp' } },
    { ...input.expectedPolicy, locations: input.expectedPolicy.locations.slice(1) },
  ]) {
    const candidate = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
      ...input,
      expectedPolicy: terms,
    });
    const failure = yield* provision(candidate).pipe(Effect.flip);
    assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(failure));
    expect(failure.reason).toBe('POLICY_TERMS_MISMATCH');
    expect(yield* observe()).toEqual(baseline);
  }
  const [receiptRow] = baseline.receipts;
  assert(receiptRow !== undefined);
  const forgedInvocationId = yield* nextId;
  const forgedReceipt = yield* fixture
    .prepareOwner((transaction) =>
      transaction.insert(inventorySourceStockItemProvisionings).values({
        ...receiptRow,
        actionInvocationId: forgedInvocationId,
        inputJson: {
          ...receiptRow.inputJson,
          expectedPolicy: {
            ...receiptRow.inputJson.expectedPolicy,
            locations: receiptRow.inputJson.expectedPolicy.locations.slice(1),
          },
        },
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime), Effect.flip);
  expect(
    Option.isSome(
      findPostgresFailure(
        forgedReceipt,
        ({ code, constraint }) => code === '23514' && constraint === 'inventory_source_provisioning_manifest_ck',
      ),
    ),
  ).toBe(true);
  expect(yield* observe()).toEqual(baseline);
  const emptyPositionsInvocationId = yield* nextId;
  const emptyPositions = yield* fixture
    .prepareOwner((transaction) =>
      transaction.insert(inventorySourceStockItemProvisionings).values({
        ...receiptRow,
        actionInvocationId: emptyPositionsInvocationId,
        provisioningJson: { ...receiptRow.provisioningJson, positions: [] },
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime), Effect.flip);
  expect(Option.isSome(findPostgresFailure(emptyPositions, ({ code }) => code === '23514'))).toBe(true);
  expect(yield* observe()).toEqual(baseline);
  const conflictingMeaning = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    ...input,
    catalogSelection: {
      ...input.catalogSelection,
      variantRef: { ...input.catalogSelection.variantRef, resourceId: yield* nextId },
    },
    exactSelectionMeaning: { id: `catalog-variant:${yield* nextId}`, kind: 'PRODUCT_VARIANT' },
  });
  // Conflict occurs after candidate Item and Positions were written; all of them must roll back.
  const divergence = yield* provision(conflictingMeaning).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(divergence));
  expect(divergence.reason).toBe('ITEM_CORRELATION_CONFLICT');
  expect(divergence.conflictRef).toEqual(first.itemCorrelation.ref);
  expect(yield* observe()).toEqual(baseline);

  const changedPolicy = yield* definePolicy(locations.slice(0, 1)).pipe(Effect.flip);
  assert(Schema.is(DefineSourceProvisioningPolicyActionIneligibleProblemSchema)(changedPolicy));
  expect(changedPolicy.reason).toBe('POLICY_ALREADY_DEFINED');
  expect(yield* observe()).toEqual(baseline);

  const newSku = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    ...conflictingMeaning,
    itemKey: 'SKU-2',
  });
  const retryKey = yield* nextId;
  fixture.faultNextTransaction('rollback');
  yield* provision(newSku, retryKey).pipe(Effect.flip);
  expect(yield* observe()).toEqual(baseline);
  const committedRetry = yield* provision(newSku, retryKey);
  expect(committedRetry.stockItem.disposition).toBe('ESTABLISHED');

  const admin = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const sql = Context.get(admin, PgClient.PgClient);

  // One bulk call: the refused item had written its Item and Positions, and takes neither neighbour with it.
  const beforeBulk = yield* observe();
  const newVariant = Effect.fn('SourceProvisioningTest.newVariant')(function* newVariant(itemKey: string) {
    const variantId = yield* nextId;
    return {
      itemKey: `effect:${itemKey}`,
      payload: {
        ...newSku,
        catalogSelection: {
          ...newSku.catalogSelection,
          variantRef: { ...newSku.catalogSelection.variantRef, resourceId: variantId },
        },
        exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
        itemKey,
      },
    };
  });
  const bulkInput = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemsBulkPayloadSchema)({
    items: [
      yield* newVariant('SKU-BULK-1'),
      { itemKey: 'effect:conflict', payload: conflictingMeaning },
      yield* newVariant('SKU-BULK-2'),
    ],
  });
  const bulkKey = yield* nextId;
  const provisionBulk = Effect.fn('SourceProvisioningTest.provisionBulk')(function* provisionBulk(
    candidate = bulkInput,
    key = bulkKey,
  ) {
    return yield* run(
      requireExecutionResult(
        ProvisionSourceStockItemsBulkResultSchema,
        executeProvisionSourceStockItemsBulkWithAuthorization(candidate, yield* authorization(), yield* nextId, {
          ...(yield* options()),
          idempotencyKey: key,
        }),
      ),
    );
  });
  const bulk = yield* provisionBulk();
  expect(bulk.items.map(({ itemKey, outcome }) => [itemKey, outcome])).toEqual([
    ['effect:SKU-BULK-1', 'COMPLETED'],
    ['effect:conflict', 'REFUSED'],
    ['effect:SKU-BULK-2', 'COMPLETED'],
  ]);
  expect(bulk.items[1]).toMatchObject({
    refusal: { conflictRef: first.itemCorrelation.ref, reason: 'ITEM_CORRELATION_CONFLICT' },
  });
  const afterBulk = yield* observe();
  expect(afterBulk.items).toHaveLength(beforeBulk.items.length + 2);
  expect(afterBulk.bindings).toHaveLength(beforeBulk.bindings.length + 2);
  expect(afterBulk.correlations).toHaveLength(beforeBulk.correlations.length + 2);
  expect(afterBulk.positions).toHaveLength(beforeBulk.positions.length + 2 * locations.length);
  expect(afterBulk.receipts).toHaveLength(beforeBulk.receipts.length + 2);
  // A caller that lost the reply asks again with its key and learns the same end of every item, without a write.
  expect(yield* provisionBulk()).toEqual(bulk);
  expect(yield* observe()).toEqual(afterBulk);
  // The key stands for exactly that request: other items under it, or the same ones in another order, are a conflict.
  const decodeBulk = Schema.decodeUnknownEffect(ProvisionSourceStockItemsBulkPayloadSchema);
  const changedBulk = yield* decodeBulk({ items: [bulkInput.items[0], yield* newVariant('SKU-BULK-CHANGED')] });
  for (const other of [{ items: EffectArray.reverse(bulkInput.items) }, changedBulk]) {
    const conflict = yield* provisionBulk(other).pipe(Effect.flip);
    assert(Schema.is(ProvisionSourceStockItemsBulkActionConflictProblemSchema)(conflict));
    expect(conflict.code).toBe('action_request_hash_conflict');
    expect(yield* observe()).toEqual(afterBulk);
  }

  // PostgreSQL fails an item after its writes: it alone is rolled back and UNAVAILABLE, and a new call settles it.
  yield* sql`create function inventory.test_receipt_outage() returns trigger language plpgsql as $$
    begin
      if new.input_json->>'itemKey' like 'SKU-DOWN-%' then
        raise exception 'the storage of a test is gone' using errcode = '58030';
      end if;
      return new;
    end $$`;
  yield* sql`create trigger test_receipt_outage before insert on inventory.source_stock_item_provisionings
    for each row execute function inventory.test_receipt_outage()`;
  const downItem = yield* newVariant('SKU-DOWN-1');
  const partlyDown = yield* decodeBulk({
    items: [yield* newVariant('SKU-UP-1'), downItem, yield* newVariant('SKU-UP-2')],
  });
  const partKey = yield* nextId;
  const part = yield* provisionBulk(partlyDown, partKey);
  expect(part.items.map(({ outcome }) => outcome)).toEqual(['COMPLETED', 'UNAVAILABLE', 'COMPLETED']);
  const afterPart = yield* observe();
  expect(afterPart.items).toHaveLength(afterBulk.items.length + 2);
  expect(afterPart.bindings).toHaveLength(afterBulk.bindings.length + 2);
  expect(afterPart.correlations).toHaveLength(afterBulk.correlations.length + 2);
  expect(afterPart.positions).toHaveLength(afterBulk.positions.length + 2 * locations.length);
  expect(afterPart.receipts).toHaveLength(afterBulk.receipts.length + 2);
  // A call that settles no item commits nothing, so its own key stays free for the same request.
  const allDown = yield* decodeBulk({ items: [downItem, yield* newVariant('SKU-DOWN-2')] });
  const downKey = yield* nextId;
  const outage = yield* provisionBulk(allDown, downKey).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemsBulkActionUnavailableProblemSchema)(outage));
  expect(yield* observe()).toEqual(afterPart);
  yield* sql`drop trigger test_receipt_outage on inventory.source_stock_item_provisionings`;
  yield* sql`drop function inventory.test_receipt_outage()`;
  // The saved answer of the first call never changes: only a call of its own settles the item it left.
  expect(yield* provisionBulk(partlyDown, partKey)).toEqual(part);
  expect(yield* observe()).toEqual(afterPart);
  const settled = yield* provisionBulk(allDown, downKey);
  expect(settled.items.map(({ outcome }) => outcome)).toEqual(['COMPLETED', 'COMPLETED']);

  // An item of another Tenant is refused by itself, whatever Tenant its neighbour has.
  const beforeMixed = yield* observe();
  const foreignItem = yield* newVariant('SKU-FOREIGN');
  const foreignTenantId = yield* nextId;
  const mixed = yield* provisionBulk(
    yield* decodeBulk({
      items: [
        {
          ...foreignItem,
          payload: {
            ...foreignItem.payload,
            catalogSelection: {
              productRef: { ...foreignItem.payload.catalogSelection.productRef, tenantId: foreignTenantId },
              variantRef: { ...foreignItem.payload.catalogSelection.variantRef, tenantId: foreignTenantId },
            },
            policyRef: { ...newSku.policyRef, tenantId: foreignTenantId },
          },
        },
        yield* newVariant('SKU-OWN'),
      ],
    }),
    yield* nextId,
  );
  expect(mixed.items).toMatchObject([
    { outcome: 'REFUSED', refusal: { reason: 'TENANT_SCOPE_MISMATCH' } },
    { outcome: 'COMPLETED' },
  ]);
  const afterMixed = yield* observe();
  expect(afterMixed.items).toHaveLength(beforeMixed.items.length + 1);
  expect(afterMixed.receipts).toHaveLength(beforeMixed.receipts.length + 1);

  // A bulk call and the single command meet on one new ERP item: one of them establishes it and the other adopts it.
  for (const round of [1, 2, 3]) {
    const beforeMeeting = yield* observe();
    const met = yield* newVariant(`SKU-MET-${round}`);
    const meeting = yield* decodeBulk({ items: [yield* newVariant(`SKU-MET-${round}-OTHER`), met] });
    const alone = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)(met.payload);
    const [together, single] = yield* Effect.all([provisionBulk(meeting, yield* nextId), provision(alone)], {
      concurrency: 2,
    });
    const [, metAnswer] = together.items;
    assert(metAnswer?.outcome === 'COMPLETED');
    expect(metAnswer.result.stockItem.ref).toEqual(single.stockItem.ref);
    expect(
      EffectArray.sort([metAnswer.result.stockItem.disposition, single.stockItem.disposition], Order.String),
    ).toEqual(['ADOPTED', 'ESTABLISHED']);
    const afterMeeting = yield* observe();
    expect(afterMeeting.items).toHaveLength(beforeMeeting.items.length + 2);
    expect(afterMeeting.positions).toHaveLength(beforeMeeting.positions.length + 2 * locations.length);
    expect(afterMeeting.receipts).toHaveLength(beforeMeeting.receipts.length + 3);
  }

  const beforeDivergentRace = yield* observe();
  const otherMeaning = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    ...newSku,
    catalogSelection: {
      ...newSku.catalogSelection,
      variantRef: { ...newSku.catalogSelection.variantRef, resourceId: yield* nextId },
    },
    exactSelectionMeaning: { id: `catalog-variant:${yield* nextId}`, kind: 'PRODUCT_VARIANT' },
    itemKey: 'SKU-RACE',
  });
  const divergentRace = yield* Effect.all(
    [
      provision(
        yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
          ...newSku,
          itemKey: 'SKU-RACE',
        }),
      ).pipe(Effect.result),
      provision(otherMeaning).pipe(Effect.result),
    ],
    { concurrency: 2 },
  );
  expect(divergentRace.filter(Result.isSuccess)).toHaveLength(1);
  const rejectedRace = divergentRace.find(Result.isFailure);
  assert(rejectedRace !== undefined && Result.isFailure(rejectedRace));
  assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(rejectedRace.failure));
  expect(rejectedRace.failure.reason).toBe('ITEM_CORRELATION_CONFLICT');
  const raceWinner = divergentRace.find(Result.isSuccess);
  assert(raceWinner !== undefined && Result.isSuccess(raceWinner));
  expect(rejectedRace.failure.conflictRef).toEqual(raceWinner.success.itemCorrelation.ref);
  const afterDivergentRace = yield* observe();
  expect(afterDivergentRace.receipts).toHaveLength(beforeDivergentRace.receipts.length + 1);
  // Only artifacts established by the winner may be added; the losing candidate leaves none.
  expect(afterDivergentRace.items.length - beforeDivergentRace.items.length).toBe(
    raceWinner.success.stockItem.disposition === 'ESTABLISHED' ? 1 : 0,
  );
  expect(afterDivergentRace.positions.length - beforeDivergentRace.positions.length).toBe(
    raceWinner.success.positions.filter(({ disposition }) => disposition === 'ESTABLISHED').length,
  );

  // Trust comes from the operation, never from either payload's Tenant or a claimed allowed location.
  const otherTenant = yield* nextId;
  const crossTenant = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    ...input,
    catalogSelection: {
      productRef: { ...input.catalogSelection.productRef, tenantId: otherTenant },
      variantRef: { ...input.catalogSelection.variantRef, tenantId: otherTenant },
    },
    policyRef: { ...input.policyRef, tenantId: otherTenant },
  });
  // A selected company does not narrow a tenant operation or confer membership in another tenant.
  const withSelection = Effect.fn('SourceProvisioningTest.withSelection')(function* withSelection(
    selectedTenantId: string,
  ) {
    return yield* run(
      executeProvisionSourceStockItemWithAuthorization(
        input,
        yield* authorization(selectedTenantId),
        yield* nextId,
        yield* options(),
      ),
    );
  });
  expect(yield* withSelection(tenantId)).toEqual(second);
  const beforeForeignTenant = yield* observe();
  const foreignTenant = yield* withSelection(otherTenant).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionForbiddenProblemSchema)(foreignTenant));
  expect(foreignTenant.code).toBe('operation_context_denied');
  expect(yield* observe()).toEqual(beforeForeignTenant);
  const tenantRejection = yield* provision(crossTenant).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(tenantRejection));
  expect(tenantRejection.reason).toBe('TENANT_SCOPE_MISMATCH');
  const foreignLocation = yield* definePolicy([
    { locationKey: 'FOREIGN', stockLocationRef: { ...warehouse.ref, tenantId: otherTenant } },
  ]).pipe(Effect.flip);
  assert(Schema.is(DefineSourceProvisioningPolicyActionIneligibleProblemSchema)(foreignLocation));
  expect(foreignLocation.reason).toBe('TENANT_SCOPE_MISMATCH');
  const rlsFailure = yield* fixture
    .prepareOwner((transaction) =>
      transaction.insert(inventorySourceProvisioningPolicyLocations).values({
        locationKey: 'FOREIGN',
        policyId: defined.policy.policyRef.resourceId,
        stockLocationId: warehouse.ref.resourceId,
        tenantId: otherTenant,
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime), Effect.flip);
  expect(
    Option.isSome(
      findPostgresFailure(
        rlsFailure,
        ({ code, constraint }) =>
          code === '42501' || (code === '23514' && constraint === 'inventory_source_provisioning_manifest_ck'),
      ),
    ),
  ).toBe(true);
  // Even a newly active matching LOCATION correlation cannot extend a previously declared set.
  const late = yield* createLocation('ERP annex');
  const lateKey = yield* Schema.decodeUnknownEffect(ExternalStockKeySchema)({
    customerConfigurationId,
    externalScope: input.expectedPolicy.externalScope,
    externalValue: 'WH-ANNEX',
    identifierKind: 'LOCATION',
    issuer,
    namespace: input.expectedPolicy.namespace,
    tenantId,
  });
  const correlationId = yield* nextId;
  yield* fixture
    .prepareOwner((transaction, scope) =>
      Effect.scoped(
        Effect.gen(function* establishAnnex() {
          const services = yield* Layer.build(
            ExternalStockCorrelationLifecycle.layer(externalStockCorrelationPersistenceForScope(transaction, scope), {
              makeCorrelationId: () => correlationId,
            }),
          );
          return yield* Context.get(services, ExternalStockCorrelationLifecycle).establish({
            effectiveFrom: defined.policy.effectiveFrom,
            externalKey: lateKey,
            ownerEvidenceRef: 'annex',
            target: { _tag: 'STOCK_LOCATION', ref: late.ref },
          });
        }),
      ),
    )
    .pipe(Effect.provideContext(ownerRuntime));
  const beforeExpansion = yield* observe();
  const expansion = yield* fixture
    .prepareOwner((transaction) =>
      transaction.insert(inventorySourceProvisioningPolicyLocations).values({
        locationKey: lateKey.externalValue,
        policyId: defined.policy.policyRef.resourceId,
        stockLocationId: late.ref.resourceId,
        tenantId,
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime), Effect.flip);
  expect(
    Option.isSome(
      findPostgresFailure(
        expansion,
        ({ code, constraint }) => code === '23514' && constraint === 'inventory_source_provisioning_manifest_ck',
      ),
    ),
  ).toBe(true);
  expect(yield* observe()).toEqual(beforeExpansion);
  const immutableFailure = yield* fixture
    .prepareOwner((transaction) =>
      transaction.update(inventorySourceProvisioningPolicies).set({ externalScope: 'rewritten' }),
    )
    .pipe(Effect.provideContext(ownerRuntime), Effect.flip);
  expect(
    Option.isSome(
      findPostgresFailure(
        immutableFailure,
        ({ code, constraint }) => code === '23514' && constraint === 'inventory_source_provisioning_immutable_ck',
      ),
    ),
  ).toBe(true);

  // The stock import finds the Position from the ERP keys alone; an unknown location key is not resolved.
  const resolve = Effect.fn('SourceProvisioningTest.resolve')(function* resolve(
    locationKey: string,
    itemKey = 'SKU-1',
  ) {
    return yield* run(
      executeSourceStockPositionResolutionWithAuthorization(
        yield* Schema.decodeUnknownEffect(SourceStockPositionResolutionRequestSchema)({
          customerConfigurationId,
          externalScope: 'erp-company:main',
          issuer,
          itemKey,
          locationKey,
          namespace: 'erp-stock',
        }),
        yield* authorization(),
        yield* nextId,
        { baseUrl: 'https://inventory.ontos.test', compositionRevision: composition.composition.revision },
      ),
    );
  });
  const resolved = yield* resolve('WH-OUTLET');
  assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[0])(resolved));
  expect(resolved).toMatchObject({
    policyRef: defined.policy.policyRef,
    positionRef: first.positions.find(({ locationKey }) => locationKey === 'WH-OUTLET')?.positionRef,
    stockItemRef: first.stockItem.ref,
    stockLocationRef: outlet.ref,
  });
  const unknownLocationResolution = yield* resolve('WH-NOWHERE');
  assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[1])(unknownLocationResolution));
  expect(unknownLocationResolution.reason).toBe('LOCATION_NOT_ALLOWED');

  // A lost acknowledgement is recovered by the original invocation id through the receipt read.
  fixture.faultNextTransaction('lost-ack');
  const lost = yield* provision().pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionCommitIndeterminateProblemSchema)(lost));
  const receipt = yield* run(
    executeSourceStockItemProvisioningReceiptWithAuthorization(
      {
        actionInvocationId: SourceStockItemProvisioningInvocationIdSchema.make(lost.invocationId),
        input: reorderedInput,
      },
      yield* authorization(),
      yield* nextId,
      { baseUrl: 'https://inventory.ontos.test', compositionRevision: composition.composition.revision },
    ),
  );
  assert(Schema.is(SourceStockItemProvisioningReceiptResponseSchema.members[0])(receipt));
  expect(receipt.receipt.input).toEqual(input);
  expect(receipt.receipt.provisioning.stockItem.ref).toEqual(first.stockItem.ref);
  expect(receipt.receipt.provisioning.positions.map(({ positionRef }) => positionRef)).toEqual(
    first.positions.map(({ positionRef }) => positionRef),
  );

  for (const initial of ['37', '0', '1']) {
    const variant = yield* nextId;
    const card = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
      ...input,
      catalogSelection: {
        ...input.catalogSelection,
        variantRef: { ...input.catalogSelection.variantRef, resourceId: variant },
      },
      exactSelectionMeaning: { ...input.exactSelectionMeaning, id: `catalog-variant:${variant}` },
      itemKey: `UNIT-${initial}`,
    });
    const old = yield* provision(card);
    const positionRef = old.positions.find((p) => p.locationKey === 'WH-MAIN')?.positionRef;
    assert(positionRef !== undefined);
    const key = {
      customerConfigurationId,
      externalScope: 'erp-company:main',
      issuer,
      namespace: 'erp-stock',
      tenantId,
    };
    const at = DateTime.formatIso(yield* DateTime.now);
    const observation = Effect.fn('SourceProvisioningTest.observation')(function* observation(
      amount: string,
      unit: typeof metre,
      revision: string,
      destination: { readonly namespace?: string; readonly outlet?: typeof positionRef } = {},
    ) {
      const namespace = destination.namespace ?? key.namespace;
      const target = destination.outlet ?? positionRef;
      const proposal = yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
        assertionId: yield* nextId,
        businessObservedAt: at,
        coverage: [],
        customerConfigurationId,
        factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
        issuer,
        itemExternalKey: { ...key, externalValue: card.itemKey, identifierKind: 'ITEM', namespace },
        locationExternalKey: {
          ...key,
          externalValue: destination.outlet === undefined ? 'WH-MAIN' : 'WH-OUTLET',
          identifierKind: 'LOCATION',
          namespace,
        },
        orderingEvidence: { _tag: 'SOURCE_REVISION', revision },
        ownerEvidenceRef: `test:${revision}`,
        positionRef: target,
        quantity: { amount, unitRef: unit },
        receivedAt: at,
        sourceReference: `erp:${revision}`,
      });
      const actionInvocationId = InventorySourceImportActionInvocationIdSchema.make(yield* nextId);
      const base = { authorizationTargetRef: target, items: [proposal] };
      const payload =
        unit === unitRef || destination.outlet !== undefined ? base : { ...base, correctSourceUnit: true as const };
      return {
        run: fixture
          .prepareOwner((tx, scope) =>
            sourceProvisioningPorts(tx, scope, composition.composition.revision).pipe(
              Effect.flatMap((correction) =>
                inventorySourceImportService(tx, scope, {
                  conflicts: inventorySourceConflictPersistenceForScope(tx, scope),
                  correction,
                }).importBatch({
                  actionInvocationId,
                  payload,
                }),
              ),
            ),
          )
          .pipe(Effect.provideContext(ownerRuntime)),
      };
    });
    expect((yield* (yield* observation(initial, unitRef, '1')).run).summary.accepted).toBe(1);
    const fractional = { ...card, expectedPolicy: { ...card.expectedPolicy, unitRef: sheet } };
    yield* provision(fractional);
    expect((yield* (yield* observation('0.5', sheet, '2')).run).summary.rejected).toBe(1);
    expect((yield* (yield* observation('12.5', metre, '2')).run).summary.rejected).toBe(1);
    const updated = { ...card, expectedPolicy: { ...card.expectedPolicy, unitRef: metre } };
    expect((yield* provision(updated)).stockItem.ref).toEqual(old.stockItem.ref);
    expect(yield* resolve('WH-MAIN', card.itemKey)).toMatchObject({ pendingUnitRef: metre, positionRef, unitRef });
    const { run: foreign } = yield* observation('12.5', metre, '2', { namespace: 'another-source' });
    expect((yield* foreign).summary.rejected).toBe(1);
    const { run: unenrolled } = yield* observation('12.5', { ...metre, resourceId: yield* nextId }, '2');
    expect((yield* unenrolled).summary.rejected).toBe(1);
    const { run: opening } = yield* observation('12.5', metre, '2');
    if (initial === '1') {
      const obligationId = yield* nextId;
      yield* fixture
        .prepareOwner((tx, scope) =>
          Effect.gen(function* reserveOldItem() {
            const [item] = yield* findStockItemsByIds(tx, scope.tenantId, [old.stockItem.ref.resourceId]);
            assert(item !== undefined);
            yield* tx.insert(inventoryObligations).values({
              attemptId: obligationId,
              authorityBackendId: issuer.backendId,
              authorityBackendKind: issuer.backendKind,
              authorityExactReservationCapability: 'SUPPORTED',
              authoritySelectedAt: DateTime.toDateUtc(DateTime.makeUnsafe(configuration.selectedAt)),
              authorityStockCorrectionCapability: 'UNSUPPORTED',
              customerConfigurationId,
              establishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(at)),
              lifecycleMeaning: 'PROVISIONAL_RESERVATION',
              obligationId,
              originKind: 'ORDER_COMMITMENT_ATTEMPT',
              ownerConfigurationId: configuration.configurationId,
              tenantId,
            });
            yield* tx.insert(inventoryObligationRequirements).values({
              bindingId: old.binding.ref.resourceId,
              catalogSelection: card.catalogSelection,
              exactSelectionMeaningId: card.exactSelectionMeaning.id,
              exactSelectionMeaningKind: card.exactSelectionMeaning.kind,
              obligationId,
              purchaseDemandOccurrenceId: obligationId,
              requestedAmount: '1',
              stockItemId: old.stockItem.ref.resourceId,
              stockItemRevision: item.revision,
              stockItemSnapshot: item,
              tenantId,
              unitModuleId: unitRef.moduleId,
              unitResourceId: unitRef.resourceId,
              unitResourceType: unitRef.resourceType,
              unitTenantId: tenantId,
            });
            yield* tx.insert(inventoryObligationAllocations).values({
              allocatedAmount: '1',
              allocationId: obligationId,
              obligationId,
              purchaseDemandOccurrenceId: obligationId,
              stockItemId: old.stockItem.ref.resourceId,
              stockPositionId: positionRef.resourceId,
              tenantId,
              unitModuleId: unitRef.moduleId,
              unitResourceId: unitRef.resourceId,
              unitResourceType: unitRef.resourceType,
              unitTenantId: tenantId,
            });
          }),
        )
        .pipe(Effect.provideContext(ownerRuntime));
      const before = yield* observe();
      expect(yield* resolve('WH-MAIN', card.itemKey)).toMatchObject({ reason: 'STOCK_UNIT_CHANGE_BLOCKED' });
      expect((yield* opening).items[0]).toMatchObject({ reason: 'STOCK_UNIT_CHANGE_BLOCKED', status: 'REJECTED' });
      expect(yield* observe()).toEqual(before);
      continue;
    }
    const { run: concurrent } = yield* observation('12.5', metre, '3');
    const [applied, other] = yield* Effect.all([opening, concurrent], { concurrency: 2 });
    expect(other.summary.accepted).toBe(1);
    expect(applied.summary.accepted + applied.summary.stale).toBe(1);
    expect(yield* opening).toEqual(applied);
    const current = yield* resolve('WH-MAIN', card.itemKey);
    assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[0])(current));
    expect(current.unitRef).toEqual(metre);
    expect(current.stockItemRef).not.toEqual(old.stockItem.ref);
    const otherLocation = yield* resolve('WH-OUTLET', card.itemKey);
    assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[0])(otherLocation));
    const { run: emptyOutlet } = yield* observation('0', metre, '4', { outlet: otherLocation.positionRef });
    expect((yield* emptyOutlet).summary.accepted).toBe(1);
    const request = yield* Schema.decodeUnknownEffect(CatalogVariantOnHandPageRequestSchema)({
      customerConfigurationId,
      variantRefs: [card.catalogSelection.variantRef],
    });
    const page = yield* fixture
      .prepareOwner((tx, scope) =>
        getReadServiceFactory(catalogVariantOnHandPageRead)(tx, scope, composition.composition.revision).pipe(
          Effect.flatMap((services) => readCatalogVariantOnHandPage(request, services, scope)),
        ),
      )
      .pipe(Effect.provideContext(ownerRuntime));
    expect(page.items).toMatchObject([
      {
        outcome: 'ON_HAND',
        stockItem: { stockItemRef: current.stockItemRef },
        total: { amount: '12.5', unitRef: metre },
      },
    ]);
    const history = yield* fixture
      .prepareOwner((tx, scope) => {
        const positions = stockPositionPersistenceForScope(tx, scope);
        return Effect.all(
          [
            positions.read(positionRef),
            positions.read(current.positionRef),
            readLatestSourceAssertions(tx, scope, [positionRef, current.positionRef]),
          ],
          { concurrency: 1 },
        );
      })
      .pipe(Effect.provideContext(ownerRuntime));
    expect(Option.getOrUndefined(history[0])).toMatchObject({
      lifecycle: 'HISTORICAL',
    });
    expect(Option.getOrUndefined(history[1])).toMatchObject({
      lifecycle: 'CURRENT',
    });
    expect(history[2].get(positionRef.resourceId)?.quantity).toEqual({ amount: initial, unitRef });
    expect(history[2].get(current.positionRef.resourceId)?.quantity).toEqual({ amount: '12.5', unitRef: metre });
  }
  // Inventory names why a provisioned item has no usable Position at a location it may hold stock at.
  const unresolvedReason = Effect.fn('SourceProvisioningTest.unresolvedReason')(function* unresolvedReason() {
    const answer = yield* resolve('WH-OUTLET');
    assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[1])(answer));
    return answer.reason;
  });
  const otherUnitId = yield* nextId;
  // The unit of a Stock Item and the rows of a Position are immutable, so both are planted past their guards.
  const pastGuards = <Result, Failure, Requirements>(statement: Effect.Effect<Result, Failure, Requirements>) =>
    sql.withTransaction(sql`set local session_replication_role = replica`.pipe(Effect.andThen(statement)));
  const setItemUnit = (resourceId: string) =>
    pastGuards(
      sql`update inventory.stock_items set stock_unit_resource_id = ${resourceId}
          where stock_item_id = ${first.stockItem.ref.resourceId}`,
    );
  yield* setItemUnit(otherUnitId);
  expect(yield* unresolvedReason()).toBe('POSITION_CONFIGURATION_MISMATCH');
  yield* setItemUnit(unitRef.resourceId);
  const outletPosition = resolved.positionRef;
  const positionEndedAt = DateTime.formatIso(yield* DateTime.now);
  yield* fixture
    .prepareOwner((transaction, scope) =>
      Effect.gen(function* endOutletPosition() {
        const persistence = stockPositionPersistenceForScope(transaction, scope);
        const current = yield* persistence.read(outletPosition);
        assert(Option.isSome(current));
        const next = yield* endStockPosition(current.value, positionEndedAt);
        yield* persistence.save({ expectedRevision: current.value.revision, next });
      }),
    )
    .pipe(Effect.provideContext(ownerRuntime));
  expect(yield* unresolvedReason()).toBe('POSITION_NOT_CURRENT');
  yield* pastGuards(sql`delete from inventory.stock_positions where stock_position_id = ${outletPosition.resourceId}`);
  expect(yield* unresolvedReason()).toBe('POSITION_NOT_FOUND');

  const endCorrelation = ({
    endedAt,
    externalValue,
    identifierKind,
  }: {
    readonly endedAt: string;
    readonly externalValue: string;
    readonly identifierKind: 'ITEM' | 'LOCATION';
  }) =>
    fixture
      .prepareOwner((transaction, scope) =>
        Effect.gen(function* revokeCorrelation() {
          const persistence = externalStockCorrelationPersistenceForScope(transaction, scope);
          const key = yield* Schema.decodeUnknownEffect(ExternalStockKeySchema)({
            customerConfigurationId,
            externalScope: 'erp-company:main',
            externalValue,
            identifierKind,
            issuer,
            namespace: 'erp-stock',
            tenantId,
          });
          const [current] = yield* persistence.findEffective(key, endedAt);
          assert(current !== undefined);
          yield* persistence.endCurrent({ current, endedAt });
        }),
      )
      .pipe(Effect.provideContext(ownerRuntime));
  // An ERP item whose link was ended is sent again: its new period would overlap the ended one. No read under the lock
  // says so any more, the insert itself refuses it, and everything the attempt wrote is rolled back.
  const endedVariant = yield* nextId;
  const endedCard = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
    ...input,
    catalogSelection: {
      ...input.catalogSelection,
      variantRef: { ...input.catalogSelection.variantRef, resourceId: endedVariant },
    },
    exactSelectionMeaning: { ...input.exactSelectionMeaning, id: `catalog-variant:${endedVariant}` },
    itemKey: 'SKU-ENDED',
  });
  expect((yield* provision(endedCard)).itemCorrelation.disposition).toBe('ESTABLISHED');
  yield* endCorrelation({
    endedAt: DateTime.formatIso(yield* DateTime.now),
    externalValue: endedCard.itemKey,
    identifierKind: 'ITEM',
  });
  const beforeResend = yield* observe();
  const otherVariant = yield* nextId;
  for (const resent of [
    endedCard,
    // For another variant the attempt has registered an Item and its Positions before it meets the ended link.
    yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
      ...endedCard,
      catalogSelection: {
        ...endedCard.catalogSelection,
        variantRef: { ...endedCard.catalogSelection.variantRef, resourceId: otherVariant },
      },
      exactSelectionMeaning: { ...endedCard.exactSelectionMeaning, id: `catalog-variant:${otherVariant}` },
    }),
  ]) {
    const refused = yield* provision(resent).pipe(Effect.flip);
    assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(refused));
    expect(refused.reason).toBe('ITEM_CORRELATION_CONFLICT');
    expect(yield* observe()).toEqual(beforeResend);
  }
  // Historical correlations still cover policy.effectiveFrom. A current-time lookup must not return them.
  yield* endCorrelation({
    endedAt: DateTime.formatIso(yield* DateTime.now),
    externalValue: 'SKU-1',
    identifierKind: 'ITEM',
  });
  const revokedItemResolution = yield* resolve('WH-OUTLET');
  assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[1])(revokedItemResolution));
  expect(revokedItemResolution.reason).toBe('ITEM_NOT_PROVISIONED');
  yield* endCorrelation({
    endedAt: DateTime.formatIso(yield* DateTime.now),
    externalValue: 'WH-OUTLET',
    identifierKind: 'LOCATION',
  });
  const revokedLocationResolution = yield* resolve('WH-OUTLET');
  assert(Schema.is(SourceStockPositionResolutionResponseSchema.members[1])(revokedLocationResolution));
  expect(revokedLocationResolution.reason).toBe('LOCATION_NOT_ALLOWED');
  const beforeRevokedProvision = yield* observe();
  const revokedProvision = yield* provision(newSku).pipe(Effect.flip);
  assert(Schema.is(ProvisionSourceStockItemActionIneligibleProblemSchema)(revokedProvision));
  expect(revokedProvision.reason).toBe('STOCK_LOCATION_NOT_ACTIVE');
  expect(yield* observe()).toEqual(beforeRevokedProvision);
  // Receipt history remains recoverable even after correlation revocation; reads never recreate authority.
  const historicalReceipt = yield* run(
    executeSourceStockItemProvisioningReceiptWithAuthorization(
      { actionInvocationId: SourceStockItemProvisioningInvocationIdSchema.make(lost.invocationId), input },
      yield* authorization(),
      yield* nextId,
      { baseUrl: 'https://inventory.ontos.test', compositionRevision: composition.composition.revision },
    ),
  );
  expect(historicalReceipt).toEqual(receipt);
});

/**
 * One staff Action defines the backend's provisioning policy once; one replay-safe Action then provisions an ERP
 * item into it, replacing the four per-item operator Actions. Provisioning twice yields the same refs and exactly
 * one Position per allowed location; the read finds the Position from the ERP keys; an unknown location is
 * refused. Every call runs under a staff token, not under a registered workload.
 */
it.layer(Layer.merge(Layer.merge(NodeCrypto.layer, NodeServices.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    'provisions one ERP item once, adopts it on every repeat, and resolves its Position by ERP keys',
    () => sourceStockItemProvisioningScenario,
  );
});
