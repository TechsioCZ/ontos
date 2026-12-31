import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { NodeCrypto } from '@effect/platform-node';
import { Array as EffectArray, Context, DateTime, Duration, Effect, Layer, Option, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import {
  SourceStockItemProvisioningReceiptRequestSchema,
  SourceStockItemProvisioningReceiptResponseSchema,
} from '../../shared/apis/source-stock-item-provisioning-receipt.ts';
import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '../../shared/apis/source-stock-position-resolution.ts';
import { makeCatalogToStockBindingLifecycle } from '../../shared/domain/catalog-to-stock-binding.ts';
import type {
  CatalogToStockBinding,
  CatalogToStockBindingPersistence,
} from '../../shared/domain/catalog-to-stock-binding.ts';
import { ExternalStockCorrelationSchema } from '../../shared/domain/external-stock-correlation.ts';
import { ExternalStockCorrelationLifecycle } from '../../src/services/external-stock-correlation-lifecycle.service.ts';
import type {
  ExternalStockCorrelation,
  ExternalStockCorrelationPersistence,
  ExternalStockKey,
} from '../../shared/domain/external-stock-correlation.ts';
import { InventoryBackendConfigurationRefSchema } from '../../shared/resources/inventory-backend-configuration.ts';
import { InventoryBackendConfigurationSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import type { InventoryBackendConfiguration } from '../../shared/domain/inventory-backend-configuration.ts';
import { SourceProvisioningPolicyRejected } from '../../shared/domain/source-provisioning-policy-rejected.ts';
import { SourceStockItemProvisioningRejected } from '../../shared/domain/source-stock-item-provisioning-rejected.ts';
import {
  ProvisionSourceStockItemInputSchema,
  ProvisionSourceStockItemPayloadSchema,
  SourceProvisioningPolicySchema,
  SourceProvisioningExpectedPolicySchema,
  SourceStockItemProvisioningInvocationIdSchema,
} from '../../shared/domain/source-provisioning.ts';
import type {
  ProvisionSourceStockItemInput,
  SourceProvisioningPolicy,
  SourceStockItemProvisioningReceipt,
} from '../../shared/domain/source-provisioning.ts';
import { StockItemRejected, StockItemSchema } from '../../shared/domain/stock-item.ts';
import type { StockItem } from '../../shared/domain/stock-item.ts';
import { StockLocationSchema } from '../../shared/domain/stock-location.ts';
import type { StockPosition } from '../../shared/domain/stock-position.ts';
import { DefineSourceProvisioningPolicyPayloadSchema } from '../../shared/actions/define-source-provisioning-policy.ts';
import { defineSourceProvisioningPolicyAction } from '../../src/actions/define-source-provisioning-policy.action.ts';
import { provisionSourceStockItemAction } from '../../src/actions/provision-source-stock-item.action.ts';
import {
  sourceStockItemProvisioningReceiptHandler,
  sourceStockItemProvisioningReceiptRead,
} from '../../src/api/source-stock-item-provisioning-receipt.read.ts';
import {
  sourceStockPositionResolutionHandler,
  sourceStockPositionResolutionRead,
} from '../../src/api/source-stock-position-resolution.read.ts';
import type { SourceStockPositionResolutionServices } from '../../src/api/source-stock-position-resolution.read.ts';
import type { ExternalStockCorrelationSetReader } from '../../src/persistence/external-stock-correlation-repository.ts';
import type { StockPositionSetPersistence } from '../../src/persistence/stock-position-repository.ts';
import {
  provisionSourceStockItem,
  recordSourceProvisioningPolicy,
  sourceProvisioningPolicyHasCurrentOwner,
} from '../../src/services/source-provisioning.service.ts';
import type {
  SourceProvisioningCorrelations,
  SourceProvisioningPolicyPorts,
  SourceStockItemProvisioningPorts,
} from '../../src/services/source-provisioning.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const configurationId = '22222222-2222-4222-8222-222222222222';
const unitId = '33333333-3333-4333-8333-333333333333';
const otherUnitId = '33333333-3333-4333-8333-333333333334';
const policyId = '44444444-4444-4444-8444-444444444444';
const warehouseId = '55555555-5555-4555-8555-555555555551';
const outletId = '55555555-5555-4555-8555-555555555552';
const variantId = '66666666-6666-4666-8666-666666666661';
const customerConfigurationId = 'akros';
const issuer = { backendId: 'akros-erp', backendKind: 'external_business_system' } as const;

const unitRef = (resourceId = unitId) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  }) as const;
const locationRef = (resourceId: string) =>
  ({
    moduleId: 'commerce.inventory',
    resourceId,
    resourceType: 'commerce.inventory.stock-location',
    tenantId,
  }) as const;
const ownerConfigurationRef = {
  moduleId: 'commerce.inventory',
  resourceId: configurationId,
  resourceType: 'commerce.inventory.inventory-backend-configuration',
  tenantId,
};

const configuration = (backend: 'external_business_system' | 'ontos_wms' = 'external_business_system') =>
  Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
    configurationId,
    customerConfigurationId,
    revision: 1,
    selectedAt: '2026-11-20T08:00:00.000Z',
    selection: {
      backend,
      backendId: issuer.backendId,
      exactReservationCapability: backend === 'ontos_wms' ? 'SUPPORTED' : 'UNSUPPORTED',
      stockCorrectionCapability: backend === 'ontos_wms' ? 'SUPPORTED' : 'UNSUPPORTED',
    },
    tenantId,
  });

const outletLocation = { locationKey: 'AKROS-PRODEJNA', stockLocationRef: locationRef(outletId) };
const warehouseLocation = { locationKey: 'AKROS-SKLAD-1', stockLocationRef: locationRef(warehouseId) };

const policy: SourceProvisioningPolicy = Schema.decodeUnknownSync(SourceProvisioningPolicySchema)({
  customerConfigurationId,
  definedAt: '2026-11-20T09:00:00.000Z',
  effectiveFrom: '2026-11-20T08:00:00.000Z',
  externalScope: 'akros',
  issuer,
  locations: [outletLocation, warehouseLocation],
  namespace: 'akros-erp',
  ownerConfigurationRef,
  policyRef: {
    moduleId: 'commerce.inventory',
    resourceId: policyId,
    resourceType: 'commerce.inventory.source-provisioning-policy',
    tenantId,
  },
  unitRef: unitRef(),
});

const expectedPolicy = Schema.decodeUnknownSync(SourceProvisioningExpectedPolicySchema)(policy);

const selection = (selectedVariantId = variantId) =>
  ({
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: '66666666-6666-4666-8666-666666666660',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: selectedVariantId,
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  }) as const;

type ProvisionInputOverrides = Partial<typeof ProvisionSourceStockItemInputSchema.Encoded>;

const provisionInput = (overrides: ProvisionInputOverrides = {}): ProvisionSourceStockItemInput =>
  Schema.decodeUnknownSync(ProvisionSourceStockItemInputSchema)({
    catalogSelection: selection(),
    exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
    expectedPolicy,
    itemKey: 'AKROS-10001-V1',
    policyRef: policy.policyRef,
    ...overrides,
  });

const reversedLocationInput = () =>
  provisionInput({ expectedPolicy: { ...expectedPolicy, locations: EffectArray.reverse(expectedPolicy.locations) } });
const movedLocationInput = () =>
  provisionInput({
    expectedPolicy: {
      ...expectedPolicy,
      locations: [
        { ...outletLocation, stockLocationRef: warehouseLocation.stockLocationRef },
        { ...warehouseLocation, stockLocationRef: outletLocation.stockLocationRef },
      ],
    },
  });

const invocation = (suffix: string) =>
  SourceStockItemProvisioningInvocationIdSchema.make(`77777777-7777-4777-8777-${suffix.padStart(12, '0')}`);

const sameKey = (left: ExternalStockKey, right: ExternalStockKey) =>
  left.customerConfigurationId === right.customerConfigurationId &&
  left.externalScope === right.externalScope &&
  left.externalValue === right.externalValue &&
  left.identifierKind === right.identifierKind &&
  left.issuer.backendId === right.issuer.backendId &&
  left.issuer.backendKind === right.issuer.backendKind &&
  left.namespace === right.namespace &&
  left.tenantId === right.tenantId;

const notExercised = Effect.die('This owner operation is not exercised by provisioning');

const correlatesKey = (
  { effectivePeriod, externalKey }: ExternalStockCorrelation,
  { namespace }: SourceProvisioningPolicy,
  key: { readonly identifierKind: 'ITEM' | 'LOCATION'; readonly value: string },
  asOf: string,
) =>
  externalKey.identifierKind === key.identifierKind &&
  externalKey.externalValue === key.value &&
  externalKey.namespace === namespace &&
  effectivePeriod.from <= asOf;

/** In-memory owner state standing in for the Inventory tables one transaction sees. */
const makeOwnerState = (selected: InventoryBackendConfiguration = configuration()) => {
  const stockItems = new Map<string, StockItem>();
  const positions = new Map<string, StockPosition>();
  const correlations: ExternalStockCorrelation[] = policy.locations.map((location, index) =>
    Schema.decodeUnknownSync(ExternalStockCorrelationSchema)({
      confirmedAt: policy.definedAt,
      correlationRef: {
        moduleId: 'commerce.inventory',
        resourceId: `99999999-9999-4999-8999-${String(index + 1).padStart(12, '0')}`,
        resourceType: 'commerce.inventory.external-stock-correlation',
        tenantId,
      },
      effectivePeriod: { from: policy.effectiveFrom, to: null },
      externalKey: {
        customerConfigurationId,
        externalScope: policy.externalScope,
        externalValue: location.locationKey,
        identifierKind: 'LOCATION',
        issuer,
        namespace: policy.namespace,
        tenantId,
      },
      lifecycle: 'CURRENT',
      ownerEvidenceRef: `seed:${location.locationKey}`,
      revision: 1,
      target: { _tag: 'STOCK_LOCATION', ref: location.stockLocationRef },
    }),
  );
  const bindings: CatalogToStockBinding[] = [];
  const receipts: SourceStockItemProvisioningReceipt[] = [];
  const policies = new Map<string, SourceProvisioningPolicy>([[policyId, policy]]);
  const currentItem = (meaningId: string) =>
    [...stockItems.values()].find(
      (item) => item.exactSelectionMeaning.id === meaningId && item.lifecycle === 'CURRENT',
    );

  const positionPersistence: StockPositionSetPersistence = {
    createAll: (created) =>
      Effect.sync(() => {
        for (const position of created) {
          positions.set(position.ref.resourceId, position);
        }
        return created;
      }),
    findForItems: ({ customerConfigurationId: customer, stockItemIds, stockLocationIds }) =>
      Effect.sync(() =>
        [...positions.values()].filter(
          ({ scope }) =>
            scope.customerConfigurationId === customer &&
            stockItemIds.includes(scope.stockItemRef.resourceId) &&
            stockLocationIds.includes(scope.stockLocationRef.resourceId),
        ),
      ),
    lockItemAndLocations: () => Effect.void,
    lockLocations: () => Effect.void,
  };
  const effectiveCorrelations = (key: ExternalStockKey, asOf: string) =>
    correlations.filter(
      (correlation) =>
        sameKey(correlation.externalKey, key) &&
        correlation.effectivePeriod.from <= asOf &&
        (correlation.effectivePeriod.to === null || correlation.effectivePeriod.to > asOf),
    );
  const correlationPersistence: ExternalStockCorrelationPersistence & ExternalStockCorrelationSetReader = {
    endCurrent: () => notExercised,
    findByRef: () => notExercised,
    findEffective: (key, asOf) => Effect.sync(() => effectiveCorrelations(key, asOf)),
    findEffectiveForKeys: (keys, asOf) => Effect.sync(() => keys.map((key) => effectiveCorrelations(key, asOf))),
    insertCurrent: (correlation) => Effect.sync(() => correlations.push(correlation)).pipe(Effect.as(correlation)),
    replaceCurrent: () => notExercised,
    saveConfirmation: () => notExercised,
  };
  const correlationPorts: SourceProvisioningCorrelations = {
    current: correlationPersistence,
    lifecycle: {
      establish: ({ correlationResourceId, input }) =>
        Effect.scoped(
          Effect.gen(function* establishCorrelation() {
            const services = yield* Layer.build(
              ExternalStockCorrelationLifecycle.layer(correlationPersistence, {
                makeCorrelationId: () => correlationResourceId,
              }),
            );
            return yield* Context.get(services, ExternalStockCorrelationLifecycle).establish(input);
          }),
        ),
    },
  };
  const bindingPersistence: CatalogToStockBindingPersistence = {
    endCurrent: () => notExercised,
    findCurrentByExactSelectionMeaning: (_tenantId, meaning) =>
      Effect.succeed(
        bindings.filter(
          ({ exactSelectionMeaning }) =>
            exactSelectionMeaning.id === meaning.id && exactSelectionMeaning.kind === meaning.kind,
        ),
      ),
    findCurrentByStockItem: (ref) =>
      Effect.succeed(
        Option.fromNullishOr(bindings.find((binding) => binding.stockItemRef.resourceId === ref.resourceId)),
      ),
    insertCurrent: (binding) => Effect.sync(() => bindings.push(binding)).pipe(Effect.as(binding)),
    readHistory: () => notExercised,
    replaceCurrent: () => notExercised,
  };
  const configurations = { findCurrent: () => Effect.succeed(Option.some(selected)) };
  const provisioningPorts: SourceStockItemProvisioningPorts = {
    bindingLifecycle: {
      establishUnbound: ({ bindingId, candidate }) =>
        makeCatalogToStockBindingLifecycle(bindingPersistence, {
          makeBindingId: () => bindingId,
          now: Effect.succeed('2026-11-21T10:00:00.000Z'),
        }).establishUnbound(candidate),
    },
    bindings: bindingPersistence,
    correlations: correlationPorts,
    policies: {
      findByRef: (ref) => Effect.succeed(Option.fromNullishOr(policies.get(ref.resourceId))),
      lockItemProvisioning: () => Effect.succeedSome(selected),
    },
    positions: positionPersistence,
    receipts: {
      append: (receipt) => Effect.sync(() => receipts.push(receipt)).pipe(Effect.as(receipt)),
      established: (input) =>
        Effect.succeed(
          Option.fromNullishOr(
            receipts.findLast(
              (r) =>
                r.input.itemKey === input.itemKey &&
                r.input.policyRef.resourceId === input.policyRef.resourceId &&
                r.provisioning.stockItem.disposition === 'ESTABLISHED',
            ),
          ),
        ),
      findByInvocation: (id) =>
        Effect.sync(() => Option.fromNullishOr(receipts.find((receipt) => receipt.actionInvocationId === id))),
    },
    stockItems: {
      findByExactSelectionMeaning: (_tenantId, meaningId) =>
        Effect.succeed(Option.fromNullishOr(currentItem(meaningId))),
      findById: (_tenantId, stockItemId) => Effect.succeed(Option.fromNullishOr(stockItems.get(stockItemId))),
      insert: (item) => {
        const existing = currentItem(item.exactSelectionMeaning.id);
        return existing === undefined
          ? Effect.sync(() => stockItems.set(item.stockItemRef.resourceId, item)).pipe(Effect.as(item))
          : Effect.fail(
              new StockItemRejected({
                code: 'stock_item_rejected',
                exactSelectionMeaningId: existing.exactSelectionMeaning.id,
                reason: 'exact_selection_meaning_already_registered',
                stockItemId: existing.stockItemRef.resourceId,
              }),
            );
      },
    },
  };
  const locations = new Map(
    [warehouseId, outletId].map((id) => [
      id,
      Schema.decodeUnknownSync(StockLocationSchema)({
        displayName: `Location ${id}`,
        lifecycle: { _tag: 'ACTIVE' },
        operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [`site:${id}`] },
        ref: locationRef(id),
        revision: 1,
      }),
    ]),
  );
  const policyPorts: SourceProvisioningPolicyPorts = {
    configurations,
    correlations: correlationPorts,
    locations: { read: (ref) => Effect.succeed(Option.fromNullishOr(locations.get(ref.resourceId))) },
    policies: {
      findByOwnerConfiguration: (ownerId) =>
        Effect.succeed(
          Option.fromNullishOr(
            [...policies.values()].find(({ ownerConfigurationRef: ref }) => ref.resourceId === ownerId),
          ),
        ),
      insert: (candidate) =>
        Effect.sync(() => policies.set(candidate.policyRef.resourceId, candidate)).pipe(
          Effect.as({ outcome: 'INSERTED' as const, policy: candidate }),
        ),
      lockOwnerConfiguration: () => Effect.void,
    },
  };
  const resolutionServices: SourceStockPositionResolutionServices = {
    findActiveLocationIds: (ids) => Effect.sync(() => new Set(ids.filter((id) => locations.has(id)))),
    findCorrelations: (resolved, keys, asOf) =>
      Effect.succeed(
        keys.map((key) => correlations.filter((correlation) => correlatesKey(correlation, resolved, key, asOf))),
      ),
    findItems: (ids) =>
      Effect.sync(() => {
        const wanted = new Set<string>(ids);
        return [...stockItems.values()].filter(({ stockItemRef }) => wanted.has(stockItemRef.resourceId));
      }),
    findPolicy: () => Effect.sync(() => Option.fromNullishOr(policies.get(policyId))),
    findPositions: (input) => positionPersistence.findForItems(input).pipe(Effect.orDie),
    pendingUnits: () => Effect.succeed(new Map()),
  };
  return {
    bindings,
    configurations,
    correlations,
    define: (locationsInput: readonly (typeof outletLocation)[]) =>
      recordSourceProvisioningPolicy(policyPorts, {
        input: Schema.decodeUnknownSync(DefineSourceProvisioningPolicyPayloadSchema)({
          customerConfigurationId,
          externalScope: 'akros',
          locations: locationsInput,
          namespace: 'akros-erp',
          ownerConfigurationRef,
          unitRef: unitRef(),
        }),
        tenantId,
      }),
    policies,
    positions,
    provision: (suffix: string, input = provisionInput()) =>
      provisionSourceStockItem(provisioningPorts, { actionInvocationId: invocation(suffix), input }),
    receipts,
    resolutionServices,
    stockItems,
  };
};

const existingItem = (overrides: Partial<typeof StockItemSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(StockItemSchema)({
    createdAt: '2026-11-20T09:30:00.000Z',
    exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
    lifecycle: 'CURRENT',
    retiredAt: null,
    revision: 1,
    stockItemRef: {
      moduleId: 'commerce.inventory',
      resourceId: '88888888-8888-4888-8888-888888888881',
      resourceType: 'commerce.inventory.stock-item',
      tenantId,
    },
    unitRef: unitRef(),
    ...overrides,
  });

const isProvisioningRejected = Schema.is(SourceStockItemProvisioningRejected);
const isPolicyRejected = Schema.is(SourceProvisioningPolicyRejected);

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Inventory source stock item provisioning', (suite) => {
  suite.effect('provisions maximum-length ERP keys with distinct bounded evidence and stable replay', () =>
    Effect.gen(function* boundedItemEvidence() {
      const state = makeOwnerState();
      const originalInput = provisionInput({ itemKey: 'A'.repeat(300) });
      const first = yield* state.provision('1', originalInput);
      const otherVariant = '66666666-6666-4666-8666-666666666662';
      yield* state.provision(
        '2',
        provisionInput({
          catalogSelection: selection(otherVariant),
          exactSelectionMeaning: { id: `catalog-variant:${otherVariant}`, kind: 'PRODUCT_VARIANT' },
          itemKey: 'B'.repeat(300),
        }),
      );
      const correlations = state.correlations.filter(({ externalKey }) => externalKey.identifierKind === 'ITEM');
      expect(correlations.map(({ externalKey }) => externalKey.externalValue)).toEqual([
        'A'.repeat(300),
        'B'.repeat(300),
      ]);
      expect(correlations.every(({ ownerEvidenceRef }) => ownerEvidenceRef.length <= 300)).toBe(true);
      expect(new Set(correlations.map(({ ownerEvidenceRef }) => ownerEvidenceRef)).size).toBe(2);
      const replay = yield* state.provision('3', originalInput);
      expect(replay.itemCorrelation.ref).toEqual(first.itemCorrelation.ref);
      expect(state.correlations.filter(({ externalKey }) => externalKey.identifierKind === 'ITEM')).toEqual(
        correlations,
      );
    }).pipe(withStandInDatabaseClock),
  );

  it('requires canonical policy references at provisioning and receipt recovery boundaries', () => {
    const nativeId = 'abcdef01-2345-4678-9abc-def012345678';
    const reference = { ...policy.policyRef, resourceId: nativeId, tenantId: nativeId };
    const referenceSchema = ProvisionSourceStockItemInputSchema.fields.policyRef;
    expect(Schema.is(referenceSchema)(reference)).toBe(true);
    for (const field of ['resourceId', 'tenantId'] as const) {
      expect(Schema.is(referenceSchema)({ ...reference, [field]: nativeId.toUpperCase() })).toBe(false);
    }
    const input = provisionInput({
      policyRef: { ...policy.policyRef, resourceId: nativeId },
    });
    const receiptRequest = { actionInvocationId: invocation('1'), input };
    expect(Schema.is(ProvisionSourceStockItemInputSchema)(input)).toBe(true);
    expect(Schema.is(SourceStockItemProvisioningReceiptRequestSchema)(receiptRequest)).toBe(true);
    const noncanonical = {
      ...input,
      policyRef: { ...input.policyRef, resourceId: nativeId.toUpperCase() },
    };
    expect(Schema.is(ProvisionSourceStockItemInputSchema)(noncanonical)).toBe(false);
    expect(Schema.is(SourceStockItemProvisioningReceiptRequestSchema)({ ...receiptRequest, input: noncanonical })).toBe(
      false,
    );
  });

  it('rejects noncanonical native policy identifiers without changing case-sensitive ERP keys', () => {
    const nativeId = 'abcdef01-2345-4678-9abc-def012345678';
    const payload = {
      customerConfigurationId,
      externalScope: 'Akros',
      locations: [
        {
          locationKey: 'Akros-Warehouse',
          stockLocationRef: { ...locationRef(nativeId), tenantId: nativeId },
        },
      ],
      namespace: 'Akros-ERP',
      ownerConfigurationRef: { ...ownerConfigurationRef, resourceId: nativeId, tenantId: nativeId },
      unitRef: { ...unitRef(nativeId), tenantId: nativeId },
    };
    expect(Schema.decodeUnknownSync(DefineSourceProvisioningPolicyPayloadSchema)(payload)).toEqual(payload);
    const uppercaseId = nativeId.toUpperCase();
    for (const field of ['resourceId', 'tenantId'] as const) {
      for (const reference of ['ownerConfigurationRef', 'unitRef'] as const) {
        expect(
          Schema.is(DefineSourceProvisioningPolicyPayloadSchema)({
            ...payload,
            [reference]: { ...payload[reference], [field]: uppercaseId },
          }),
        ).toBe(false);
      }
      expect(
        Schema.is(DefineSourceProvisioningPolicyPayloadSchema)({
          ...payload,
          locations: payload.locations.map((location) => ({
            ...location,
            stockLocationRef: { ...location.stockLocationRef, [field]: uppercaseId },
          })),
        }),
      ).toBe(false);
    }
  });

  it('validates the shared Tenant authority and backend selection without coercing incompatible brands', () => {
    const now = '2026-11-22T10:00:00.000Z';
    expect(sourceProvisioningPolicyHasCurrentOwner(policy, configuration(), now)).toBe(true);
    expect(sourceProvisioningPolicyHasCurrentOwner(policy, configuration('ontos_wms'), now)).toBe(false);
    expect(sourceProvisioningPolicyHasCurrentOwner(policy, configuration(), '2026-11-19T10:00:00.000Z')).toBe(false);
    const otherTenant = Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
      ...configuration(),
      tenantId: '11111111-1111-4111-8111-111111111112',
    });
    expect(sourceProvisioningPolicyHasCurrentOwner(policy, otherTenant, now)).toBe(false);
  });

  it('encodes the same Core action payload for the same allowed-location set', () => {
    const encode = Schema.encodeSync(provisionSourceStockItemAction.descriptor.payloadSchema);
    expect(provisionSourceStockItemAction.descriptor.payloadSchema).toBe(ProvisionSourceStockItemPayloadSchema);
    expect(encode(reversedLocationInput())).toEqual(encode(provisionInput()));
    expect(encode(movedLocationInput())).not.toEqual(encode(provisionInput()));
    const decoded = Schema.decodeUnknownSync(ProvisionSourceStockItemPayloadSchema)(reversedLocationInput());
    expect(decoded.expectedPolicy.locations).toEqual(provisionInput().expectedPolicy.locations);
    const foreignTenant = {
      ...provisionInput(),
      policyRef: Schema.decodeUnknownSync(ProvisionSourceStockItemInputSchema.fields.policyRef)({
        ...policy.policyRef,
        tenantId: '11111111-1111-4111-8111-111111111112',
      }),
    };
    expect(() => Schema.decodeUnknownSync(ProvisionSourceStockItemPayloadSchema)(foreignTenant)).toThrow();
    expect(() => encode(foreignTenant)).toThrow();
  });

  it('gives reordered Define policy locations the same native request identity', () => {
    const input = Schema.decodeUnknownSync(DefineSourceProvisioningPolicyPayloadSchema)({
      customerConfigurationId,
      externalScope: 'akros',
      locations: [outletLocation, warehouseLocation],
      namespace: 'akros-erp',
      ownerConfigurationRef,
      unitRef: unitRef(),
    });
    const reversed = { ...input, locations: EffectArray.reverse(input.locations) };
    const { actionKey, owningModuleKey, payloadSchema, schemaVersion } =
      defineSourceProvisioningPolicyAction.descriptor;
    const principal = { principalId: '11111111-1111-4111-8111-111111111113', tenantId };
    const hash = (payload: typeof input) =>
      computeActionRequestHash({
        actionKey,
        normalizedPayload: Schema.encodeSync(DefineSourceProvisioningPolicyPayloadSchema)(payload),
        owningModuleKey,
        principal,
        schemaVersion,
        target: {},
      });
    expect(hash(reversed)).toBe(hash(input));
    expect(Schema.decodeUnknownSync(payloadSchema)(reversed)).toEqual(input);
    expect(Schema.encodeSync(DefineSourceProvisioningPolicyPayloadSchema)(reversed)).toEqual(input);
    expect(reversed.locations).toEqual(EffectArray.reverse(input.locations));
    expect(
      hash(
        Schema.decodeUnknownSync(DefineSourceProvisioningPolicyPayloadSchema)({
          ...input,
          locations: [outletLocation, { ...warehouseLocation, stockLocationRef: locationRef(otherUnitId) }],
        }),
      ),
    ).not.toBe(hash(input));
  });

  it('publishes the exact canonical owner request identity without changing receipt input order', () => {
    const principal = { principalId: '11111111-1111-4111-8111-111111111113', tenantId };
    const { actionKey, owningModuleKey, payloadSchema, schemaVersion } = provisionSourceStockItemAction.descriptor;
    const ownerHash = computeActionRequestHash({
      actionKey,
      normalizedPayload: Schema.encodeSync(payloadSchema)(provisionInput()),
      owningModuleKey,
      principal,
      schemaVersion,
      target: {},
    });
    for (const input of [provisionInput(), reversedLocationInput()]) {
      expect(
        computeActionRequestHash({
          actionKey,
          normalizedPayload: Schema.encodeSync(ProvisionSourceStockItemPayloadSchema)(input),
          owningModuleKey,
          principal,
          schemaVersion,
          target: {},
        }),
      ).toBe(ownerHash);
      const receipt = Schema.decodeUnknownSync(SourceStockItemProvisioningReceiptRequestSchema)({
        actionInvocationId: invocation('1'),
        input,
      });
      expect(receipt.input.expectedPolicy.locations).toEqual(input.expectedPolicy.locations);
    }
    expect(
      computeActionRequestHash({
        actionKey,
        normalizedPayload: Schema.encodeSync(ProvisionSourceStockItemPayloadSchema)(movedLocationInput()),
        owningModuleKey,
        principal,
        schemaVersion,
        target: {},
      }),
    ).not.toBe(ownerHash);
  });

  suite.effect('replays the original invocation across reordered locations but rejects a moved location', () =>
    Effect.gen(function* stableInvocationReplay() {
      const state = makeOwnerState();
      const original = yield* state.provision('1', reversedLocationInput());
      expect(yield* state.provision('1', provisionInput())).toEqual(original);
      const different = yield* state.provision('1', movedLocationInput()).pipe(Effect.flip);
      assert(isProvisioningRejected(different));
      expect(different.reason).toBe('POLICY_TERMS_MISMATCH');
      expect(state.receipts[0]?.input).toEqual(reversedLocationInput());
      expect(state.receipts).toHaveLength(1);
      expect(state.receipts[0]?.provisioning.stockItem.disposition).toBe('ESTABLISHED');
    }).pipe(withStandInDatabaseClock),
  );

  it('does not admit a bare policy reference', () => {
    expect(Schema.is(ProvisionSourceStockItemInputSchema)(Struct.omit(provisionInput(), ['expectedPolicy']))).toBe(
      false,
    );
  });

  suite.effect('rejects any mismatched enrolled term before mutating Inventory', () =>
    Effect.gen(function* refusesForeignTerms() {
      const state = makeOwnerState();
      const originalCorrelations = [...state.correlations];
      for (const mismatch of [
        { customerConfigurationId: 'another-customer' },
        { issuer: { ...issuer, backendId: 'another-erp' } },
        { issuer: { ...issuer, backendKind: 'ontos_wms' } },
        { namespace: 'another-namespace' },
        { externalScope: 'another-scope' },
        { unitRef: unitRef(otherUnitId) },
        { locations: [outletLocation] },
        { locations: [...policy.locations, { locationKey: 'extra', stockLocationRef: locationRef(otherUnitId) }] },
        { locations: [outletLocation, { ...warehouseLocation, locationKey: 'renamed' }] },
        {
          locations: [
            { ...outletLocation, stockLocationRef: warehouseLocation.stockLocationRef },
            { ...warehouseLocation, stockLocationRef: outletLocation.stockLocationRef },
          ],
        },
      ] as const) {
        const input = provisionInput({ expectedPolicy: { ...expectedPolicy, ...mismatch } });
        const failure = yield* Effect.flip(state.provision('1', input));
        assert(isProvisioningRejected(failure));
        expect(failure.reason).toBe('POLICY_TERMS_MISMATCH');
        expect(failure.conflictRef).toEqual(policy.policyRef);
        expect([state.stockItems.size, state.positions.size, state.bindings.length, state.receipts.length]).toEqual([
          0, 0, 0, 0,
        ]);
        expect(state.correlations).toEqual(originalCorrelations);
      }
      const reordered = provisionInput({
        expectedPolicy: { ...expectedPolicy, locations: EffectArray.reverse(expectedPolicy.locations) },
      });
      const first = yield* state.provision('1', reordered);
      expect(yield* state.provision('1', reordered)).toEqual(first);
      expect(state.receipts).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('does not recreate a revoked LOCATION correlation or provision through a different backend', () =>
    Effect.gen(function* revokedAuthority() {
      const state = makeOwnerState();
      state.correlations.splice(0, 1);
      const revoked = yield* state.provision('1').pipe(Effect.flip);
      assert(isProvisioningRejected(revoked));
      expect(revoked.reason).toBe('STOCK_LOCATION_NOT_ACTIVE');
      expect(state.stockItems.size).toBe(0);
      expect(state.receipts).toHaveLength(0);
      const wrongOwner = makeOwnerState(configuration('ontos_wms'));
      const rejected = yield* wrongOwner.provision('1').pipe(Effect.flip);
      assert(isProvisioningRejected(rejected));
      expect(rejected.reason).toBe('BACKEND_CONFLICT');
      expect(wrongOwner.stockItems.size).toBe(0);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'establishes the Stock Item, one Position per allowed location, the ITEM correlation and the binding',
    () =>
      Effect.gen(function* establishesEverything() {
        const state = makeOwnerState();
        const result = yield* state.provision('1');

        expect(result.stockItem.disposition).toBe('ESTABLISHED');
        expect(result.itemCorrelation.disposition).toBe('ESTABLISHED');
        expect(result.binding.disposition).toBe('ESTABLISHED');
        expect(result.positions.map(({ disposition, locationKey }) => [locationKey, disposition])).toEqual([
          ['AKROS-PRODEJNA', 'ESTABLISHED'],
          ['AKROS-SKLAD-1', 'ESTABLISHED'],
        ]);
        expect(state.stockItems.size).toBe(1);
        expect(state.positions.size).toBe(2);
        const correlation = state.correlations.find(({ externalKey }) => externalKey.identifierKind === 'ITEM');
        expect(correlation?.externalKey).toMatchObject({
          customerConfigurationId,
          externalScope: 'akros',
          externalValue: 'AKROS-10001-V1',
          identifierKind: 'ITEM',
          issuer,
          namespace: 'akros-erp',
        });
        expect(correlation?.effectivePeriod.from).toBe(policy.effectiveFrom);
        expect(correlation?.target.ref).toEqual(result.stockItem.ref);
        expect(state.bindings[0]?.stockItemRef).toEqual(result.stockItem.ref);
        for (const position of state.positions.values()) {
          expect(position.onHand).toMatchObject({ meaning: 'ON_HAND', ownerConfigurationRef });
          expect(position.scope.unitRef).toEqual(unitRef());
        }
        expect(state.receipts).toHaveLength(1);
        expect(state.receipts[0]?.provisioning).toEqual(result);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('changes nothing on a repeat and returns the same refs, every part adopted', () =>
    Effect.gen(function* replays() {
      const state = makeOwnerState();
      const first = yield* state.provision('1');
      const second = yield* state.provision('2');

      expect(second.stockItem).toEqual({ disposition: 'ADOPTED', ref: first.stockItem.ref });
      expect(second.itemCorrelation).toEqual({ disposition: 'ADOPTED', ref: first.itemCorrelation.ref });
      expect(second.binding).toEqual({ disposition: 'ADOPTED', ref: first.binding.ref });
      expect(second.positions).toEqual(first.positions.map((position) => ({ ...position, disposition: 'ADOPTED' })));
      expect([state.stockItems.size, state.positions.size, state.correlations.length, state.bindings.length]).toEqual([
        1, 2, 3, 1,
      ]);
      expect(state.receipts.map(({ actionInvocationId }) => actionInvocationId)).toEqual([
        invocation('1'),
        invocation('2'),
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('provisions an enrolled metre item and all its positions in metres, not pieces', () =>
    Effect.gen(function* provisionMetres() {
      const state = makeOwnerState();
      const metre = unitRef(otherUnitId);
      state.policies.set(policyId, { ...policy, additionalUnits: [{ code: 'm', divisible: true, unitRef: metre }] });
      const input = provisionInput({ expectedPolicy: { ...expectedPolicy, unitRef: metre } });
      const result = yield* state.provision('1', input);
      expect(state.stockItems.get(result.stockItem.ref.resourceId)?.unitRef).toEqual(metre);
      expect([...state.positions.values()].map((position) => position.scope.unitRef)).toEqual(
        policy.locations.map(() => metre),
      );
      expect(yield* state.provision('1', input)).toEqual(result);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('adopts a Stock Item an operator registered by hand in the policy Unit', () =>
    Effect.gen(function* adoptsManualItem() {
      const state = makeOwnerState();
      const manual = existingItem();
      state.stockItems.set(manual.stockItemRef.resourceId, manual);
      const result = yield* state.provision('1');

      expect(result.stockItem).toEqual({ disposition: 'ADOPTED', ref: manual.stockItemRef });
      expect(result.positions.every(({ disposition }) => disposition === 'ESTABLISHED')).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a Stock Item of the meaning in another Unit', () =>
    Effect.gen(function* refusesUnit() {
      const state = makeOwnerState();
      const manual = existingItem({ unitRef: unitRef(otherUnitId) });
      state.stockItems.set(manual.stockItemRef.resourceId, manual);
      const failure = yield* Effect.flip(state.provision('1'));

      assert(isProvisioningRejected(failure));
      expect(failure.reason).toBe('STOCK_UNIT_CONFLICT');
      expect(failure.conflictRef).toEqual(manual.stockItemRef);
      expect(state.positions.size).toBe(0);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a meaning id registered with another selection kind', () =>
    Effect.gen(function* refusesKind() {
      const state = makeOwnerState();
      const manual = existingItem({
        exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'SET_VARIANT' },
      });
      state.stockItems.set(manual.stockItemRef.resourceId, manual);
      const failure = yield* Effect.flip(state.provision('1'));

      assert(isProvisioningRejected(failure));
      expect(failure.reason).toBe('EXACT_SELECTION_MEANING_CONFLICT');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses an ERP item key that already correlates to another Stock Item', () =>
    Effect.gen(function* refusesCorrelation() {
      const state = makeOwnerState();
      const first = yield* state.provision('1');
      const otherVariant = '66666666-6666-4666-8666-666666666662';
      const failure = yield* Effect.flip(
        state.provision(
          '2',
          provisionInput({
            catalogSelection: selection(otherVariant),
            exactSelectionMeaning: { id: `catalog-variant:${otherVariant}`, kind: 'PRODUCT_VARIANT' },
          }),
        ),
      );

      assert(isProvisioningRejected(failure));
      expect(failure.reason).toBe('ITEM_CORRELATION_CONFLICT');
      expect(failure.conflictRef).toEqual(first.itemCorrelation.ref);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a meaning already bound to another Catalog selection', () =>
    Effect.gen(function* refusesBinding() {
      const state = makeOwnerState();
      const first = yield* state.provision('1');
      const failure = yield* Effect.flip(
        state.provision('2', provisionInput({ catalogSelection: selection('66666666-6666-4666-8666-666666666669') })),
      );

      assert(isProvisioningRejected(failure));
      expect(failure.reason).toBe('BINDING_CONFLICT');
      expect(failure.conflictRef).toEqual(first.binding.ref);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses an unknown provisioning policy before touching any owner record', () =>
    Effect.gen(function* refusesPolicy() {
      const state = makeOwnerState();
      state.policies.clear();
      const failure = yield* Effect.flip(state.provision('1'));

      assert(isProvisioningRejected(failure));
      expect(failure.reason).toBe('POLICY_NOT_FOUND');
      expect(state.stockItems.size).toBe(0);
    }),
  );
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Inventory source provisioning policy', (suite) => {
  suite.effect('defines a maximum-length ERP location key without truncation or oversized evidence', () =>
    Effect.gen(function* boundedLocationEvidence() {
      const state = makeOwnerState();
      state.policies.clear();
      const locationKey = 'L'.repeat(300);
      const result = yield* state.define([{ ...warehouseLocation, locationKey }]);
      expect(result.outcome).toBe('DEFINED');
      expect(result.policy.locations.map((location) => location.locationKey)).toEqual([locationKey]);
      const correlation = state.correlations.find(({ externalKey }) => externalKey.externalValue === locationKey);
      assert(correlation !== undefined);
      expect(correlation.ownerEvidenceRef.length).toBeLessThanOrEqual(300);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('defines the policy once, correlates each location key, and replays identical content exactly', () =>
    Effect.gen(function* definesOnce() {
      const state = makeOwnerState();
      state.policies.clear();
      state.correlations.length = 0;
      const defined = yield* state.define([warehouseLocation, outletLocation]);
      expect(defined.outcome).toBe('DEFINED');
      expect(defined.policy).toMatchObject({ effectiveFrom: '2026-11-20T08:00:00.000Z', issuer });
      expect(
        state.correlations.map(({ externalKey, target }) => [
          externalKey.identifierKind,
          externalKey.externalValue,
          target.ref.resourceId,
        ]),
      ).toEqual([
        ['LOCATION', 'AKROS-PRODEJNA', outletId],
        ['LOCATION', 'AKROS-SKLAD-1', warehouseId],
      ]);

      expect(yield* state.define([outletLocation, warehouseLocation])).toEqual({
        outcome: 'EXACT_REPLAY',
        policy: defined.policy,
      });
      expect(state.correlations).toHaveLength(2);

      const changed = yield* Effect.flip(state.define([outletLocation]));
      assert(isPolicyRejected(changed));
      expect(changed.reason).toBe('POLICY_ALREADY_DEFINED');
      expect(changed.conflictRef).toEqual(defined.policy.policyRef);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a backend that is not an external business system', () =>
    Effect.gen(function* refusesWms() {
      const state = makeOwnerState(configuration('ontos_wms'));
      state.policies.clear();
      const failure = yield* Effect.flip(state.define([warehouseLocation]));
      assert(isPolicyRejected(failure));
      expect(failure.reason).toBe('OWNER_CONFIGURATION_NOT_EXTERNAL');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses an unknown Stock Location and a location key that names another Stock Location', () =>
    Effect.gen(function* refusesLocations() {
      const state = makeOwnerState();
      state.policies.clear();
      const unknown = yield* Effect.flip(
        state.define([
          { locationKey: 'AKROS-SKLAD-9', stockLocationRef: locationRef('55555555-5555-4555-8555-555555555559') },
        ]),
      );
      assert(isPolicyRejected(unknown));
      expect(unknown.reason).toBe('STOCK_LOCATION_NOT_FOUND');

      yield* state.define([warehouseLocation]);
      state.policies.clear();
      const moved = yield* Effect.flip(
        state.define([{ locationKey: warehouseLocation.locationKey, stockLocationRef: locationRef(outletId) }]),
      );
      assert(isPolicyRejected(moved));
      expect(moved.reason).toBe('LOCATION_CORRELATION_CONFLICT');
    }).pipe(withStandInDatabaseClock),
  );
});

const unchanged = (position: StockPosition): StockPosition => position;
const isResolved = Schema.is(SourceStockPositionResolutionResponseSchema.members[0]);
const isUnresolved = Schema.is(SourceStockPositionResolutionResponseSchema.members[1]);
const isRecorded = Schema.is(SourceStockItemProvisioningReceiptResponseSchema.members[0]);
const isIndeterminate = Schema.is(SourceStockItemProvisioningReceiptResponseSchema.members[1]);

const singleResolutionInstantScenario = Effect.gen(function* singleResolutionInstant() {
  const boundary = '2026-11-22T10:00:00.000Z';
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(boundary)) - 1);
  const state = makeOwnerState();
  yield* state.provision('1');
  const instants: string[] = [];
  const services: SourceStockPositionResolutionServices = {
    ...state.resolutionServices,
    findCorrelations: (resolved, keys, asOf) =>
      Effect.gen(function* correlationsAtInstant() {
        instants.push(asOf);
        yield* TestClock.adjust(Duration.millis(2));
        const found = yield* state.resolutionServices.findCorrelations(resolved, keys, asOf);
        // The LOCATION authority ends, and the ITEM authority starts, exactly at the boundary.
        return found.map((candidates, index) =>
          (keys[index]?.identifierKind === 'LOCATION') === asOf < boundary ? candidates : [],
        );
      }),
  };
  const response = yield* sourceStockPositionResolutionHandler(
    yield* Schema.decodeUnknownEffect(SourceStockPositionResolutionRequestSchema)({
      customerConfigurationId,
      externalScope: policy.externalScope,
      issuer,
      itemKey: 'AKROS-10001-V1',
      locationKey: warehouseLocation.locationKey,
      namespace: policy.namespace,
    }),
    { services },
  );
  assert(isUnresolved(response.result));
  expect(response.result.reason).toBe('ITEM_NOT_PROVISIONED');
  expect(instants).toEqual(['2026-11-22T09:59:59.999Z']);
});

const resolvesScenario = Effect.gen(function* resolves() {
  const state = makeOwnerState();
  const provisioned = yield* state.provision('1');
  let retired = false;
  let changedPosition = unchanged;
  let found: 'all' | 'none' = 'all';
  const services: SourceStockPositionResolutionServices = {
    ...state.resolutionServices,
    findItems: (ids) =>
      state.resolutionServices.findItems(ids).pipe(
        Effect.flatMap((items) =>
          Effect.forEach(
            items,
            (item) =>
              retired
                ? Schema.decodeUnknownEffect(StockItemSchema)({
                    ...item,
                    lifecycle: 'RETIRED',
                    retiredAt: '2026-11-22T10:00:00.000Z',
                    revision: 2,
                  }).pipe(Effect.orDie)
                : Effect.succeed(item),
            { concurrency: 1 },
          ),
        ),
      ),
    findPositions: (input) =>
      state.resolutionServices
        .findPositions(input)
        .pipe(
          Effect.map((positions) => (found === 'none' ? [] : positions.map((position) => changedPosition(position)))),
        ),
  };
  const resolve = (keys: { readonly itemKey: string; readonly locationKey: string }) =>
    sourceStockPositionResolutionHandler(
      Schema.decodeUnknownSync(SourceStockPositionResolutionRequestSchema)({
        customerConfigurationId,
        externalScope: 'akros',
        issuer,
        namespace: 'akros-erp',
        ...keys,
      }),
      { services },
    ).pipe(Effect.map(({ result }) => result));

  const resolved = yield* resolve({ itemKey: 'AKROS-10001-V1', locationKey: 'AKROS-SKLAD-1' });
  assert(isResolved(resolved));
  expect(resolved.positionRef).toEqual(
    provisioned.positions.find(({ locationKey }) => locationKey === 'AKROS-SKLAD-1')?.positionRef,
  );
  expect(resolved.stockItemRef).toEqual(provisioned.stockItem.ref);
  expect(resolved.stockLocationRef).toEqual(locationRef(warehouseId));

  const otherLocation = yield* resolve({ itemKey: 'AKROS-10001-V1', locationKey: 'AKROS-SKLAD-9' });
  assert(isUnresolved(otherLocation));
  expect(otherLocation.reason).toBe('LOCATION_NOT_ALLOWED');
  const otherItem = yield* resolve({ itemKey: 'AKROS-99999', locationKey: 'AKROS-SKLAD-1' });
  assert(isUnresolved(otherItem));
  expect(otherItem.reason).toBe('ITEM_NOT_PROVISIONED');
  const missed = Effect.fnUntraced(function* missed() {
    const answer = yield* resolve({ itemKey: 'AKROS-10001-V1', locationKey: 'AKROS-SKLAD-1' });
    assert(isUnresolved(answer));
    return answer.reason;
  });
  found = 'none';
  expect(yield* missed()).toBe('POSITION_NOT_FOUND');
  found = 'all';
  changedPosition = (position) => ({ ...position, lifecycle: 'HISTORICAL' });
  expect(yield* missed()).toBe('POSITION_NOT_CURRENT');
  changedPosition = (position) => ({
    ...position,
    scope: { ...position.scope, unitRef: { ...position.scope.unitRef, resourceId: outletId } },
  });
  expect(yield* missed()).toBe('POSITION_CONFIGURATION_MISMATCH');
  changedPosition = (position) => ({
    ...position,
    onHand: {
      ...position.onHand,
      ownerConfigurationRef: {
        ...position.onHand.ownerConfigurationRef,
        resourceId: InventoryBackendConfigurationRefSchema.fields.resourceId.make(outletId),
      },
    },
  });
  expect(yield* missed()).toBe('POSITION_CONFIGURATION_MISMATCH');
  changedPosition = unchanged;
  // A retired Item is named as such, although its correlation and Position still exist.
  retired = true;
  const retiredItem = yield* resolve({ itemKey: 'AKROS-10001-V1', locationKey: 'AKROS-SKLAD-1' });
  assert(isUnresolved(retiredItem));
  expect(retiredItem.reason).toBe('STOCK_ITEM_RETIRED');
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Inventory source Stock Position resolution and provisioning receipt',
  (suite) => {
    it.layer(NodeCrypto.layer)((timed) => {
      timed.effect('never combines LOCATION and ITEM authority from opposite sides of an effective boundary', () =>
        singleResolutionInstantScenario.pipe(withStandInDatabaseClock),
      );
    });

    suite.effect('resolves the exact provisioned Position and names every miss', () =>
      resolvesScenario.pipe(withStandInDatabaseClock),
    );

    suite.effect('answers a receipt only for the exact original input', () =>
      Effect.gen(function* recovers() {
        const state = makeOwnerState();
        yield* state.provision('1', reversedLocationInput());
        const [receipt] = state.receipts;
        assert(receipt !== undefined);
        const context = {
          scope: { tenantId },
          services: { findOriginal: () => Effect.succeed(Option.some(receipt)) },
        };
        const recorded = yield* sourceStockItemProvisioningReceiptHandler(
          { actionInvocationId: invocation('1'), input: provisionInput() },
          context,
        );
        assert(isRecorded(recorded.result));
        expect(recorded.result.receipt).toEqual(receipt);
        expect(recorded.result.receipt.input).toEqual(reversedLocationInput());
        const moved = yield* sourceStockItemProvisioningReceiptHandler(
          { actionInvocationId: invocation('1'), input: movedLocationInput() },
          context,
        );
        assert(isIndeterminate(moved.result));
        const other = yield* sourceStockItemProvisioningReceiptHandler(
          { actionInvocationId: invocation('1'), input: provisionInput({ itemKey: 'AKROS-10002-V1' }) },
          context,
        );
        assert(isIndeterminate(other.result));
        expect(other.result.retryCommand).toBe(true);
      }).pipe(withStandInDatabaseClock),
    );

    it('admits the provisioning workload without requiring staff, and keeps Inventory tenant-scoped', () => {
      expect(provisionSourceStockItemAction.descriptor.accessWorkload?.workloads).toEqual([
        'commerce.inventory.source-provision',
      ]);
      expect(defineSourceProvisioningPolicyAction.descriptor.accessWorkload).toBeUndefined();
      for (const descriptor of [
        provisionSourceStockItemAction.descriptor,
        defineSourceProvisioningPolicyAction.descriptor,
        sourceStockItemProvisioningReceiptRead.descriptor,
        sourceStockPositionResolutionRead.descriptor,
      ]) {
        expect(descriptor.legalEntityScope).toBe('forbidden');
      }
      for (const read of [sourceStockItemProvisioningReceiptRead, sourceStockPositionResolutionRead]) {
        expect(read.descriptor.accessWorkload?.workloads).toEqual([
          'commerce.inventory.source-provision',
          'commerce.inventory.source-read',
        ]);
      }
    });
  },
);
