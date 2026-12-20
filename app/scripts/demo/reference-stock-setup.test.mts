import { randomUUID } from 'node:crypto';
import { Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { demoId } from './fixture-ids.mts';
import { setupReferenceStock } from './reference-stock-setup.mts';
import type { SeedClient } from './seed-client.mts';

const input = {
  legalEntityId: '6c182746-49ca-4074-93f5-3bdfa4d6139b',
  marketId: '567de350-9c42-8454-a484-8a8a609e30e3',
  shellUrl: 'https://ontos.web-revolution.cz',
  storefrontAppId: 'ontos-demo-reference',
  tenantId: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
};
const source = 'ontos-demo-reference-v1';
const ref = <const M extends string, const K extends string>(
  moduleId: M,
  kind: K,
  resourceId: string = randomUUID(),
) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${kind}` as const,
  tenantId: input.tenantId,
});
const inventory = 'commerce.inventory';
const catalog = 'commerce.catalog';
const selection = {
  productRef: ref(catalog, 'product'),
  unitRef: ref(catalog, 'product-unit', demoId(source, 'unit-piece')),
  variantRef: ref(catalog, 'variant', demoId(source, 'variant:ONTOS-REFERENCE-01')),
};
const fixture = () => {
  const customerConfigurationId = randomUUID();
  const { productRef, unitRef, variantRef } = selection;
  const ownerConfigurationRef = ref(
    inventory,
    'inventory-backend-configuration',
    demoId(source, `backend:${customerConfigurationId}`),
  );
  const createdAt = '2026-12-01T10:00:00.000Z';
  const configuration = {
    configurationId: ownerConfigurationRef.resourceId,
    customerConfigurationId,
    revision: 1,
    selectedAt: createdAt,
    selection: {
      backend: 'ontos_wms',
      backendId: source,
      exactReservationCapability: 'SUPPORTED',
      stockCorrectionCapability: 'SUPPORTED',
    },
    tenantId: input.tenantId,
  };
  const stockLocation = {
    displayName: 'OntOS Demo – referenční sklad',
    lifecycle: { _tag: 'ACTIVE' },
    operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [`${source}:${customerConfigurationId}`] },
    ref: ref(inventory, 'stock-location'),
    revision: 1,
  };
  const stockItemRef = ref(inventory, 'stock-item');
  const exactSelectionMeaning = { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' };
  const stockItem = {
    createdAt,
    exactSelectionMeaning,
    lifecycle: 'CURRENT',
    retiredAt: null,
    revision: 1,
    stockItemRef,
    unitRef,
  };
  const bindingRef = ref(inventory, 'catalog-to-stock-binding', demoId(source, `binding:${variantRef.resourceId}`));
  const binding = {
    bindingRef,
    catalogSelection: { productRef, variantRef },
    effectiveFrom: createdAt,
    exactSelectionMeaning,
    revision: 1,
    stockItemRef,
    unitRef,
  };
  const initial = {
    createdAt,
    endedAt: null,
    lifecycle: 'CURRENT',
    onHand: { _tag: 'UNKNOWN', meaning: 'ON_HAND', ownerConfigurationRef, unitRef },
    ref: ref(inventory, 'stock-position'),
    revision: 1,
    scope: { customerConfigurationId, stockItemRef, stockLocationRef: stockLocation.ref, unitRef },
  };
  const quantity = { amount: '7', unitRef };
  const counted = {
    ...initial,
    onHand: {
      _tag: 'CURRENT',
      evidenceRef: randomUUID(),
      meaning: 'ON_HAND',
      observedAt: createdAt,
      ownerConfigurationRef,
      quantity,
    },
    revision: 2,
  };
  const state = { conflict: false, counted: false, established: false, foreignBinding: false, foreignOwner: false };
  const keys = new Set<string>();
  const call: SeedClient['call'] = (audience, path, schema, payload, response, write) =>
    Effect.gen(function* mock() {
      expect(audience).toBe('inventory');
      expect(Boolean(write)).toBe(path.startsWith('/inventory/actions/'));
      const wire = yield* Schema.encodeEffect(Schema.fromJsonString(schema))(payload);
      if (write === true) {
        keys.add(`${path}:${wire}`);
      }
      const position = state.counted ? counted : initial;
      const item = {
        positions: [
          {
            onHand: state.counted
              ? { _tag: 'OWNER_RECORDED', observedAt: createdAt, quantity }
              : { _tag: 'NOT_ESTABLISHED', state: 'UNKNOWN' },
            positionRef: initial.ref,
            stockLocation: { displayName: stockLocation.displayName, ref: stockLocation.ref },
          },
        ],
        stockItem: {
          bindingRef: state.foreignBinding ? ref(inventory, 'catalog-to-stock-binding') : bindingRef,
          exactSelectionMeaning,
          stockItemRef,
          unitRef,
        },
        variantRef,
        ...(state.counted ? { outcome: 'ON_HAND', total: quantity } : { outcome: 'ON_HAND_UNKNOWN' }),
      };
      const responses = {
        '/inventory/actions/create-stock-location': { stockLocation },
        '/inventory/actions/establish-catalog-to-stock-binding': binding,
        '/inventory/actions/establish-stock-position': { stockPosition: initial },
        '/inventory/actions/register-stock-item': { stockItem },
        '/inventory/actions/select-inventory-backend': state.conflict
          ? {
              configuration,
              conflictRef: ref(inventory, 'inventory-source-conflict'),
              fallbackApplied: false,
              outcome: 'BACKEND_CONFIGURATION_CONFLICT',
            }
          : { configuration, outcome: 'SELECTED' },
        '/reads/catalog-variant-on-hand-page': {
          backend: { backendId: source, kind: 'ontos_wms' },
          customerConfigurationId,
          items: [state.established ? item : { outcome: 'NO_STOCK_ITEM', variantRef }],
          purpose: 'INFORMATIONAL_DISPLAY',
          sharingEligibility: 'NOT_EVALUATED',
        },
        '/reads/current-stock-evidence-for-availability': {
          evidence: {
            binding,
            committedObligations: [],
            customerFacingAvailabilityPublished: false,
            position,
            provisionalReserved: {
              allocationCount: 0,
              currentness: 'CURRENT',
              derivation: 'CURRENT_SUCCESSFUL_RESERVATION_ALLOCATIONS',
              meaning: 'RESERVED',
              owner: 'INVENTORY',
              quantity: { amount: '0', unitRef },
            },
            purpose: 'STOCK_EVIDENCE_ONLY',
            sourceEvidence: {
              _tag: 'OWNER_MANAGED',
              onHand: position.onHand,
              ownerConfiguration: state.foreignOwner
                ? { ...configuration, configurationId: randomUUID() }
                : configuration,
              physicalOnHandReusableProof: 'NOT_PROVIDED',
            },
            stockItem,
            stockLocation,
            unresolvedReservationEffectConstraints: [],
          },
        },
      };
      if (path === '/inventory/actions/establish-stock-position') {
        state.established = true;
      }
      return yield* Schema.decodeUnknownEffect(response)(
        Object.entries(responses).find(([route]) => route === path)?.[1],
      );
    });
  return {
    configuration,
    counted,
    initial,
    keys,
    run: (id: string = customerConfigurationId) =>
      setupReferenceStock(input, { call }, selection, id).pipe(Effect.provide(FetchHttpClient.layer)),
    state,
  };
};
it.effect('replays five stable writes, returning fresh owner evidence without resetting a counted position', () =>
  Effect.gen(function* replay() {
    const f = fixture();
    expect((yield* f.run()).position).toEqual(f.initial);
    expect(f.keys.size).toBe(5);
    expect((yield* f.run()).position).toEqual(f.initial);
    f.state.counted = true;
    expect((yield* f.run()).position).toEqual(f.counted);
    expect(f.keys.size).toBe(5);
  }),
);
it.effect('rejects absent mapping, backend conflicts and unsupported WMS before stock writes', () =>
  Effect.gen(function* reject() {
    const f = fixture();
    expect(Exit.isFailure(yield* Effect.exit(f.run('')))).toBe(true);
    expect(f.keys.size).toBe(0);
    f.state.conflict = true;
    expect(Exit.isFailure(yield* Effect.exit(f.run()))).toBe(true);
    f.state.conflict = false;
    f.configuration.selection.stockCorrectionCapability = 'UNSUPPORTED';
    expect(Exit.isFailure(yield* Effect.exit(f.run()))).toBe(true);
    expect(f.keys.size).toBe(1);
  }),
);
it.effect('refuses another binding or a different current owner on replay', () =>
  Effect.gen(function* reject() {
    const f = fixture();
    yield* f.run();
    f.state.foreignBinding = true;
    expect(Exit.isFailure(yield* Effect.exit(f.run()))).toBe(true);
    f.state.foreignBinding = false;
    f.state.foreignOwner = true;
    expect(Exit.isFailure(yield* Effect.exit(f.run()))).toBe(true);
  }),
);
