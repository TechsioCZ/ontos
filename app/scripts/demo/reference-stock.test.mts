import { randomUUID } from 'node:crypto';
import { Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { demoId } from './fixture-ids.mts';
import { provisionReferenceStock } from './reference-stock.mts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

const source = 'ontos-demo-reference-v1';
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const ref = <const M extends string, const K extends string>(moduleId: M, kind: K, resourceId: string = randomUUID()) =>
  ({ moduleId, resourceId, resourceType: `${moduleId}.${kind}`, tenantId }) as const;
const fixture = () => {
  const customerConfigurationId = randomUUID();
  const input = {
    customerConfigurationId,
    legalEntityId: '6c182746-49ca-4074-93f5-3bdfa4d6139b',
    marketId: '567de350-9c42-8454-a484-8a8a609e30e3',
    shellUrl: 'https://ontos.web-revolution.cz',
    storefrontAppId: 'ontos-demo-reference',
    tenantId,
  };
  const catalog = 'commerce.catalog';
  const productRef = ref(catalog, 'product');
  const variantRef = ref(catalog, 'variant', demoId(source, 'variant:ONTOS-REFERENCE-01'));
  const unitRef = ref(catalog, 'product-unit', demoId(source, 'unit-piece'));
  const selection = { productRef, unitRef, variantRef };
  const inventory = 'commerce.inventory';
  const stockItemRef = ref(inventory, 'stock-item');
  const stockLocationRef = ref(inventory, 'stock-location');
  const positionRef = ref(inventory, 'stock-position');
  const ownerConfigurationRef = ref(
    inventory,
    'inventory-backend-configuration',
    demoId(source, `backend:${customerConfigurationId}`),
  );
  const bindingRef = ref(inventory, 'catalog-to-stock-binding', demoId(source, `binding:${variantRef.resourceId}`));
  const exactSelectionMeaning = { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' };
  const stockItem = { exactSelectionMeaning, lifecycle: 'CURRENT', stockItemRef, unitRef };
  const binding = {
    bindingRef,
    catalogSelection: { productRef, variantRef },
    exactSelectionMeaning,
    stockItemRef,
    unitRef,
  };
  const stockLocation = {
    displayName: 'OntOS Demo – referenční sklad',
    lifecycle: { _tag: 'ACTIVE' },
    operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [`${source}:${customerConfigurationId}`] },
    ref: stockLocationRef,
  };
  const configuration = {
    configurationId: ownerConfigurationRef.resourceId,
    customerConfigurationId,
    selection: {
      backend: 'ontos_wms',
      backendId: source,
      exactReservationCapability: 'SUPPORTED',
      stockCorrectionCapability: 'SUPPORTED',
    },
    tenantId,
  };
  const createdAt = '2026-12-01T10:00:00.000Z';
  const initial = {
    createdAt,
    endedAt: null,
    lifecycle: 'CURRENT',
    onHand: { _tag: 'UNKNOWN', meaning: 'ON_HAND', ownerConfigurationRef, unitRef },
    ref: positionRef,
    revision: 1,
    scope: { customerConfigurationId, stockItemRef, stockLocationRef, unitRef },
  };
  const quantity = { amount: '10', unitRef };
  const countId = demoId(source, `opening:${customerConfigurationId}:${positionRef.resourceId}`);
  const countReference = 'DEV Demo fixture opening balance: ONTOS-REFERENCE-01';
  const correction = {
    _tag: 'APPLIED',
    actionInvocationId: randomUUID(),
    appliedAt: '2026-12-01T10:01:00.000Z',
    authorityConfigurationRef: ownerConfigurationRef,
    businessObservedAt: createdAt,
    correctedQuantity: quantity,
    correctionId: countId,
    coverageEvidence: [],
    customerConfigurationId,
    evaluatedMaterialEffectIds: [],
    evidenceKind: 'ONTOS_WMS_OWNER_EVIDENCE',
    expectedPositionRevision: 1,
    explanatoryDelta: null,
    issuer: { backendId: source, backendKind: 'ontos_wms' },
    materialChange: 'UNRESOLVED_BASELINE',
    ownerEvidenceRef: `ontos-wms:opening-count:${countId}`,
    positionRef,
    positionRevisionAfter: 2,
    previousOnHand: initial.onHand,
    principalId: randomUUID(),
    reason: { code: 'OPENING_COUNT', reference: countReference },
    reconcilesCorrectionId: null,
    sourceAssertionId: null,
    sourceEvidenceId: countId,
    sourceOrderingEvidence: { _tag: 'OWNER_ORDER_KEY', key: '00000000000000000001' },
    sourceReference: countReference,
  };
  const current = {
    ...initial,
    onHand: {
      _tag: 'CURRENT',
      evidenceRef: correction.ownerEvidenceRef,
      meaning: 'ON_HAND',
      observedAt: createdAt,
      ownerConfigurationRef,
      quantity,
    },
    revision: 2,
  };
  const state = {
    counted: false,
    external: false,
    failBefore: false,
    lost: false,
    replay: false,
    stale: false,
    wrongItem: false,
  };
  const writes: string[] = [];
  const call: SeedClient['call'] = (audience, path, schema, payload, _response, write) =>
    Effect.gen(function* owner() {
      expect(audience).toBe('inventory');
      if (path === '/inventory/actions/record-opening-count') {
        expect(write).toBe(true);
        writes.push(yield* Schema.encodeEffect(Schema.fromJsonString(schema))(payload));
        expect(payload).toEqual({
          countId,
          countReference,
          customerConfigurationId,
          expectedPositionRevision: 1,
          observedAt: createdAt,
          positionRef,
          quantity,
          stockItemRef,
          stockLocationRef,
        });
        if (state.failBefore) {
          return yield* new DemoSeedError({ reason: 'No commit' });
        }
        state.counted = true;
        if (state.lost) {
          return yield* new DemoSeedError({ reason: 'Lost receipt' });
        }
        return yield* Schema.decodeUnknownEffect(_response)({
          correction,
          outcome: state.replay ? 'EXACT_REPLAY' : 'APPLIED',
          position: current,
        });
      }
      const position = state.counted ? current : initial;
      const responses = {
        '/inventory/actions/create-stock-location': { stockLocation },
        '/inventory/actions/establish-catalog-to-stock-binding': binding,
        '/inventory/actions/establish-stock-position': { stockPosition: initial },
        '/inventory/actions/register-stock-item': { stockItem },
        '/inventory/actions/select-inventory-backend': { configuration, outcome: 'SELECTED' },
        '/reads/catalog-variant-on-hand-page': {
          backend: { backendId: source, kind: 'ontos_wms' },
          customerConfigurationId,
          items: [
            {
              outcome: state.counted ? 'ON_HAND' : 'ON_HAND_UNKNOWN',
              positions: [
                {
                  onHand: state.counted
                    ? {
                        _tag: state.external ? 'SOURCE_REPORTED' : 'OWNER_RECORDED',
                        observedAt: current.onHand.observedAt,
                        quantity,
                      }
                    : { _tag: 'NOT_ESTABLISHED', state: 'UNKNOWN' },
                  positionRef,
                  stockLocation: { ref: stockLocationRef },
                },
              ],
              stockItem: {
                bindingRef,
                exactSelectionMeaning,
                stockItemRef: state.counted && state.wrongItem ? ref(inventory, 'stock-item') : stockItemRef,
                unitRef,
              },
              total: quantity,
              variantRef,
            },
          ],
        },
        '/reads/current-stock-evidence-for-availability': {
          evidence: {
            binding,
            position: state.stale && state.counted ? initial : position,
            sourceEvidence: { _tag: 'OWNER_MANAGED', onHand: position.onHand, ownerConfiguration: configuration },
            stockItem,
            stockLocation,
          },
        },
      };
      return Object.entries(responses).find(([route]) => route === path)?.[1];
    });
  return {
    configuration,
    correction,
    current,
    initial,
    quantity,
    run: provisionReferenceStock(input, { call }, selection).pipe(Effect.provide(FetchHttpClient.layer)),
    state,
    writes,
  };
};
it.effect('reuses the exact opening count after a failed delivery and verifies the owner on replay', () =>
  Effect.gen(function* replay() {
    const f = fixture();
    f.state.failBefore = true;
    expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
    f.state.failBefore = false;
    f.state.replay = true;
    yield* f.run;
    expect(f.writes).toHaveLength(2);
    expect(f.writes[0]).toBe(f.writes[1]);
  }),
);
it.effect('does not credit again after a committed count loses its response or stock changes', () =>
  Effect.gen(function* lost() {
    const f = fixture();
    f.state.lost = true;
    expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
    f.quantity.amount = '3';
    yield* f.run;
    f.quantity.amount = '0';
    expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
    expect(f.writes).toHaveLength(1);
  }),
);
it.effect('refuses other owners and later unknown positions before counting', () =>
  Effect.gen(function* refuse() {
    for (const field of ['backend', 'revision'] as const) {
      const f = fixture();
      if (field === 'backend') {
        f.configuration.selection.backend = 'external_business_system';
      } else {
        f.initial.revision = 3;
      }
      expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
      expect(f.writes).toHaveLength(0);
    }
  }),
);
it.effect('requires fresh owner evidence and the exact owner-recorded variant after opening', () =>
  Effect.gen(function* readback() {
    for (const field of ['external', 'stale', 'wrongItem'] as const) {
      const f = fixture();
      f.state[field] = true;
      expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
      expect(f.writes).toHaveLength(1);
    }
  }),
);
it.effect('rejects a different observation even when all owner reads agree', () =>
  Effect.gen(function* observation() {
    for (const mismatch of ['correction', 'position', 'both', 'evidenceRef']) {
      const f = fixture();
      const wrongTime = '2026-12-01T10:00:30.000Z';
      if (mismatch === 'evidenceRef') {
        f.current.onHand.evidenceRef = randomUUID();
      } else if (mismatch !== 'position') {
        f.correction.businessObservedAt = wrongTime;
      }
      if (mismatch === 'position' || mismatch === 'both') {
        f.current.onHand.observedAt = wrongTime;
      }
      expect(yield* Effect.flip(f.run)).toBeInstanceOf(DemoSeedError);
    }
  }),
);
it.effect('rejects a replay attributed to another opening count or source', () =>
  Effect.gen(function* identity() {
    for (const field of [
      'correctionId',
      'sourceEvidenceId',
      'ownerEvidenceRef',
      'sourceReference',
      'code',
      'reference',
    ] as const) {
      const f = fixture();
      f.state.replay = true;
      if (field === 'code' || field === 'reference') {
        f.correction.reason[field] = 'OTHER_COUNT';
      } else {
        f.correction[field] = randomUUID();
      }
      expect(yield* Effect.flip(f.run)).toBeInstanceOf(DemoSeedError);
    }
  }),
);
