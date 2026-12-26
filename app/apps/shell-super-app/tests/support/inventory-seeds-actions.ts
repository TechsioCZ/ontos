import { DateTime, Effect, Schema } from 'effect';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import type { World } from './commerce-storefront-world.ts';
import { OwnerActionFailure, capabilitiesOf, ownerActionRaw, resourceIdOf } from './owner-actions.ts';
import type { OwnerActionStaff } from './owner-actions.ts';

/*
 * Inventory's stock of the composed world, written by Inventory's own Actions as the Tenant's staff (E29 #1906, lane w95),
 * the way `owner-seeds.ts` does for the other owners. The Customer Configuration selects an EXTERNAL Business System as its one
 * Inventory Backend (`stockCorrectionCapability: SUPPORTED`), because that is the only backend whose ON_HAND quantity an
 * operator can state through a public Action: the source's absolute figure is imported as an assertion and then
 * applied to the Position by `correct-stock-position`. The OntOS WMS owner evidence that Action also accepts has no
 * writer in the tree (`stock-correction-source-evidence-repository.ts` only reads), so an `ontos_wms` Position
 * cannot be given a quantity by an Action.
 *
 * NOT written by an Action: Stock Sharing Eligibility. `establish-stock-sharing-eligibility` answers 503 because no
 * Commerce scope validator exists in a deployed Inventory (`StockSharingCommerceScopeValidator` has only Inventory's own
 * interface, its Context key is private to Inventory, and no issue names the Commerce owner that provides it or how it
 * is reached), while Availability counts only Positions that Inventory's sharing resolution finds shared into the
 * purchase context. `shareStockBySql` therefore writes that one relation, and nothing else, by the administrative login.
 */

/** Inventory's unit in the world: the gateway audience and the Shell prefix of its Actions. */
const UNIT = 'inventory';
/** Inventory's module key, in its resource references. */
const MODULE = 'commerce.inventory';
const BACKEND_TYPE = 'commerce.inventory.inventory-backend-configuration';
const UNIT_TYPE = 'commerce.catalog.product-unit';
const SELECT = 'select-inventory-backend';
const REGISTER = 'register-stock-item';
const BIND = 'establish-catalog-to-stock-binding';
const LOCATE = 'create-stock-location';
const POSITION = 'establish-stock-position';
const CORRELATE = 'establish-external-stock-correlation';
const IMPORT = 'import-source-assertion';
const CORRECT = 'correct-stock-position';
const REASON = { code: 'E29_WORLD_SEED', reference: 'E29 composed world seed' } as const;
const uuid = () => globalThis.crypto.randomUUID();

type Body = typeof Schema.JsonObject.Type;

const ConfigurationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('InventoryBackendConfigurationId'),
);
const SelectedSchema = Schema.Struct({
  configuration: Schema.Struct({
    configurationId: ConfigurationIdSchema,
    selectedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  }),
  outcome: Schema.String,
});
const LocationSchema = Schema.Struct({ stockLocation: Schema.Struct({ ref: Schema.Json }) });
const StockItemSchema = Schema.Struct({ stockItem: Schema.Struct({ stockItemRef: Schema.Json }) });
const PositionSchema = Schema.Struct({ stockPosition: Schema.Struct({ ref: Schema.Json, revision: Schema.Number }) });
const CorrectedSchema = Schema.Struct({ outcome: Schema.String });
const ACCEPTED = /"status":"ACCEPTED"/u;
const CODE = /"code":"(?<code>[^"]+)"/u;

const unreadable = (label: string) => () =>
  new OwnerActionFailure({ reason: `${label} answered an unreadable result` });
const read = <S extends Schema.Decoder<unknown>>(schema: S, value: Schema.Json, label: string) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(unreadable(label)));
const refused = (label: string, outcome: string) => new OwnerActionFailure({ reason: `${label} answered ${outcome}` });

/** The Inventory Actions this seed calls, to name in the staff's role. */
export const inventorySeedActions = [SELECT, REGISTER, BIND, LOCATE, POSITION, CORRELATE, IMPORT, CORRECT].map(
  (slug) => `${MODULE}/${slug}` as const,
);

/** The staff Principal's role for the Inventory Actions, in the Tenant context (all eight forbid a Legal Entity). */
export const assignInventoryStaffRole = (accessCase: AccessAdminCase) =>
  accessCase.assignRole({ capabilityKeys: capabilitiesOf(accessCase, inventorySeedActions), persona: 'member' });

export interface InventoryStockedVariant {
  /** ON_HAND of the Variant's one Position, as the external source states it. */
  readonly onHand: string;
  readonly productId: string;
  readonly variantId: string;
}

export interface InventoryStockInput {
  /** The Customer Configuration the deployment names for the Tenant. */
  readonly customerConfigurationId: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly variants: readonly InventoryStockedVariant[];
}

const stockByActions = Effect.fn('InventorySeeds.stockByActions')(function* stockByActions(
  staff: OwnerActionStaff,
  input: InventoryStockInput,
) {
  const { customerConfigurationId, tenantId, unitId } = input;
  const issuer = { backendId: 'e29-world-erp', backendKind: 'external_business_system' } as const;
  // Inventory's own answer in full: its refusals name the reason that the shared helper's 1500 characters cut off.
  const call = Effect.fn('InventorySeeds.call')(function* call(action: string, body: Body) {
    const answer = yield* ownerActionRaw(staff, { action, body, module: UNIT });
    if (answer.status !== 200) {
      const code = CODE.exec(answer.text)?.groups?.['code'] ?? '';
      return yield* new OwnerActionFailure({
        reason: `${UNIT}/${action} answered ${answer.status} ${code}: ${answer.text.slice(-600)}`,
      });
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(answer.text).pipe(
      Effect.mapError(unreadable(action)),
    );
  });
  const ref = (resourceType: string, resourceId: string) => ({ moduleId: MODULE, resourceId, resourceType, tenantId });
  const catalogRef = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId,
  });

  const selected = yield* call(SELECT, {
    authorizationTargetRef: ref(BACKEND_TYPE, uuid()),
    customerConfigurationId,
    selection: {
      backend: issuer.backendKind,
      backendId: issuer.backendId,
      exactReservationCapability: 'UNSUPPORTED',
      stockCorrectionCapability: 'SUPPORTED',
    },
  });
  const { configuration, outcome } = yield* read(SelectedSchema, selected, SELECT);
  if (outcome !== 'SELECTED') {
    return yield* refused(SELECT, outcome);
  }
  const unitRef = catalogRef(UNIT_TYPE, unitId);
  const key = (identifierKind: 'ITEM' | 'LOCATION', externalValue: string) => ({
    customerConfigurationId,
    externalScope: 'e29-world:main',
    externalValue,
    identifierKind,
    issuer,
    namespace: 'e29-world-stock',
    tenantId,
  });
  const correlate = (externalKey: ReturnType<typeof key>, target: Body) =>
    call(CORRELATE, {
      correlationRef: ref('commerce.inventory.external-stock-correlation', uuid()),
      effectiveFrom: configuration.selectedAt,
      externalKey,
      ownerEvidenceRef: `e29-world-stock:${externalKey.identifierKind}:${externalKey.externalValue}`,
      target,
    });

  const created = yield* call(LOCATE, {
    displayName: 'E29 world warehouse',
    operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: ['e29-world-site:main'] },
  });
  const locationRef = (yield* read(LocationSchema, created, LOCATE)).stockLocation.ref;
  yield* correlate(key('LOCATION', 'WH-MAIN'), { _tag: 'STOCK_LOCATION', ref: locationRef });

  const positionIds: string[] = [];
  for (const [index, variant] of input.variants.entries()) {
    const exactSelectionMeaning = { id: `catalog-variant:${variant.variantId}`, kind: 'PRODUCT_VARIANT' } as const;
    const registered = yield* call(REGISTER, { exactSelectionMeaning, unitRef });
    const { stockItem } = registered;
    const { stockItemRef } = (yield* read(StockItemSchema, registered, REGISTER)).stockItem;
    yield* call(BIND, {
      bindingRef: ref('commerce.inventory.catalog-to-stock-binding', uuid()),
      candidate: {
        catalogSelection: {
          productRef: catalogRef('commerce.catalog.product', variant.productId),
          variantRef: catalogRef('commerce.catalog.variant', variant.variantId),
        },
        exactSelectionMeaning,
        stockItem: stockItem ?? null,
      },
      evidence: { authority: 'INVENTORY_BINDING_OWNER', ownerEvidenceRef: `e29-world-binding:${variant.variantId}` },
    });
    const established = yield* call(POSITION, {
      ownerConfigurationRef: ref(BACKEND_TYPE, configuration.configurationId),
      scope: { customerConfigurationId, stockItemRef, stockLocationRef: locationRef, unitRef },
    });
    const { stockPosition } = yield* read(PositionSchema, established, POSITION);
    const itemKey = key('ITEM', `SKU-${index}-${variant.variantId}`);
    yield* correlate(itemKey, { _tag: 'STOCK_ITEM', ref: stockItemRef });

    // The source states the absolute ON_HAND; Inventory accepts it as an assertion of the selected backend and the
    // operator then applies it to the Position as a Stock Correction. The quantity never travels in a Position Action.
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const assertionId = uuid();
    const imported = yield* call(IMPORT, {
      authorizationTargetRef: stockPosition.ref,
      items: [
        {
          assertionId,
          businessObservedAt: observedAt,
          coverage: [],
          customerConfigurationId,
          factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
          issuer,
          itemExternalKey: itemKey,
          locationExternalKey: key('LOCATION', 'WH-MAIN'),
          orderingEvidence: { _tag: 'SOURCE_REVISION', revision: '1' },
          ownerEvidenceRef: `e29-world-stock:snapshot:${variant.variantId}`,
          positionRef: stockPosition.ref,
          quantity: { amount: variant.onHand, unitRef },
          receivedAt: observedAt,
          sourceReference: `e29-world-stock:snapshot:${variant.variantId}`,
        },
      ],
    });
    const outcomes = JSON.stringify(imported);
    if (!ACCEPTED.test(outcomes)) {
      return yield* refused(IMPORT, outcomes);
    }
    const corrected = yield* call(CORRECT, {
      correctionId: uuid(),
      customerConfigurationId,
      evidence: { _tag: 'EXTERNAL_SOURCE_ASSERTION', sourceAssertionId: assertionId },
      expectedPositionRevision: stockPosition.revision,
      positionRef: stockPosition.ref,
      reason: REASON,
    });
    const correction = yield* read(CorrectedSchema, corrected, CORRECT);
    if (correction.outcome !== 'APPLIED') {
      return yield* refused(CORRECT, correction.outcome);
    }
    positionIds.push(yield* resourceIdOf(stockPosition.ref, 'the Position'));
  }
  return { configurationId: configuration.configurationId, positionIds };
});

/**
 * One external Inventory Backend and, per Variant, its Stock Item, binding, Location, Position, the source's item and location
 * keys and its accepted ON_HAND, all by Inventory's Actions. Returns the backend configuration and the Position ids.
 */
export const seedInventoryStockByActions = Effect.fn('InventorySeeds.stock')(function* seedInventoryStockByActions(
  world: Pick<World, 'accessCase' | 'staff'>,
  input: InventoryStockInput,
) {
  const { staff } = world;
  if (staff === null) {
    return yield* new OwnerActionFailure({ reason: 'The world seeds by SQL: start it with `seedByActions`' });
  }
  yield* assignInventoryStaffRole(world.accessCase);
  return yield* stockByActions(staff, input);
});

/**
 * SUBSTITUTED (stock-sharing-eligibility, owner Inventory, #851 `Establish Stock Sharing Eligibility`): the positive Current
 * relation that shares each Position into the storefront's Selling Legal Entity, Channel, Market and Storefront, by SQL.
 * Replace by `establish-stock-sharing-eligibility` once a Commerce scope validator is provided.
 */
export const shareStockBySql = Effect.fn('InventorySeeds.shareStockBySql')(function* shareStockBySql(
  accessCase: Pick<AccessAdminCase, 'admin'>,
  input: {
    readonly channel?: 'B2B' | 'B2C';
    readonly configurationId: string;
    readonly customerConfigurationId: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly positionIds: readonly string[];
    readonly storefrontAppId: string;
    readonly tenantId: string;
  },
) {
  for (const positionId of input.positionIds) {
    yield* accessCase.admin
      .unsafe(
        `insert into inventory.stock_sharing_eligibilities
           (channel, commerce_market_id, commerce_validation_evidence_ref, commerce_validation_observed_at, current_revision,
            customer_configuration_id, effective_from, eligibility_id, lifecycle_state, owner_configuration_id,
            selling_legal_entity_id, stock_position_id, storefront_app_id, tenant_id)
         values ('${input.channel ?? 'B2C'}', '${input.marketId}', 'commerce-owner-proof', now() - interval '1 hour', 1,
                 '${input.customerConfigurationId}', now() - interval '1 hour', '${uuid()}', 'CURRENT',
                 '${input.configurationId}', '${input.legalEntityId}', '${positionId}', '${input.storefrontAppId}',
                 '${input.tenantId}')`,
      )
      .pipe(Effect.orDie);
  }
});
