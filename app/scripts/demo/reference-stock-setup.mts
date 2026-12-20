import { isDeepStrictEqual as same } from 'node:util';
import { Effect, Predicate, Schema } from 'effect';
import type { seedReferenceOffer } from './reference-offer.mts';
import type { SeedClient, SeedTarget } from './seed-client.mts';
import { demoId } from './fixture-ids.mts';
import { DemoSeedError } from './seed-client.mts';
import {
  CurrentStockEvidenceForAvailabilityRequestSchema,
  CurrentStockEvidenceForAvailabilityResponseSchema,
} from '../../verticals/inventory/shared/apis/current-stock-evidence-for-availability.ts';
import {
  SelectInventoryBackendPayloadSchema,
  SelectInventoryBackendResultSchema,
} from '../../verticals/inventory/shared/actions/select-inventory-backend.ts';
import {
  CreateStockLocationPayloadSchema,
  CreateStockLocationResultSchema,
} from '../../verticals/inventory/shared/actions/create-stock-location.ts';
import {
  RegisterStockItemPayloadSchema,
  RegisterStockItemResultSchema,
} from '../../verticals/inventory/shared/actions/register-stock-item.ts';
import {
  EstablishCatalogToStockBindingPayloadSchema,
  EstablishCatalogToStockBindingResultSchema,
} from '../../verticals/inventory/shared/actions/establish-catalog-to-stock-binding.ts';
import {
  EstablishStockPositionPayloadSchema,
  EstablishStockPositionResultSchema,
} from '../../verticals/inventory/shared/actions/establish-stock-position.ts';
import {
  CatalogVariantOnHandPageRequestSchema,
  CatalogVariantOnHandPageResponseSchema,
} from '../../verticals/inventory/shared/apis/catalog-variant-on-hand-page.ts';

type Selection = Pick<Effect.Success<ReturnType<typeof seedReferenceOffer>>, 'productRef' | 'variantRef' | 'unitRef'>;
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const source = 'ontos-demo-reference-v1';
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
const refuse = (reason: string) => new DemoSeedError({ reason });
const ref = <const T extends string>(resourceType: T, key: string) =>
  ({ moduleId: 'commerce.inventory', resourceId: demoId(source, key), resourceType, tenantId }) as const;

export const setupReferenceStock = (
  input: SeedTarget & { marketId: string; storefrontAppId: string },
  client: Pick<SeedClient, 'call'>,
  selection: Selection,
  customerConfigurationId: string,
) =>
  Effect.gen(function* setup() {
    const { productRef, unitRef, variantRef } = selection;
    if (
      input.shellUrl !== 'https://ontos.web-revolution.cz' ||
      input.tenantId !== tenantId ||
      input.legalEntityId !== '6c182746-49ca-4074-93f5-3bdfa4d6139b' ||
      input.marketId !== '567de350-9c42-8454-a484-8a8a609e30e3' ||
      input.storefrontAppId !== 'ontos-demo-reference' ||
      !uuid(customerConfigurationId) ||
      [productRef, variantRef, unitRef].some(
        (r) => r.tenantId !== tenantId || r.moduleId !== 'commerce.catalog' || !uuid(r.resourceId),
      ) ||
      variantRef.resourceId !== demoId(source, 'variant:ONTOS-REFERENCE-01') ||
      unitRef.resourceId !== demoId(source, 'unit-piece')
    ) {
      return yield* refuse('Not the DEV reference stock target');
    }
    const ownerConfigurationRef = ref(
      'commerce.inventory.inventory-backend-configuration',
      `backend:${customerConfigurationId}`,
    );
    const backend = {
      backend: 'ontos_wms',
      backendId: source,
      exactReservationCapability: 'SUPPORTED',
      stockCorrectionCapability: 'SUPPORTED',
    } as const;
    const result = yield* client.call(
      'inventory',
      '/inventory/actions/select-inventory-backend',
      Schema.toEncoded(SelectInventoryBackendPayloadSchema),
      { authorizationTargetRef: ownerConfigurationRef, customerConfigurationId, selection: backend },
      Schema.toEncoded(SelectInventoryBackendResultSchema),
      true,
    );
    const { configuration } = result;
    if (
      result.outcome === 'BACKEND_CONFIGURATION_CONFLICT' ||
      configuration.tenantId !== tenantId ||
      configuration.customerConfigurationId !== customerConfigurationId ||
      configuration.configurationId !== ownerConfigurationRef.resourceId ||
      !same(configuration.selection, backend)
    ) {
      return yield* refuse('Conflicting reference Inventory backend');
    }
    const bindingRef = ref('commerce.inventory.catalog-to-stock-binding', `binding:${variantRef.resourceId}`);
    const exactSelectionMeaning = { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' } as const;
    const catalogSelection = { productRef, variantRef };
    const readPage = Effect.gen(function* read() {
      const page = yield* client.call(
        'inventory',
        '/reads/catalog-variant-on-hand-page',
        Schema.toEncoded(CatalogVariantOnHandPageRequestSchema),
        { customerConfigurationId, variantRefs: [variantRef] },
        Schema.toEncoded(CatalogVariantOnHandPageResponseSchema),
      );
      const [item] = page.items;
      if (
        page.customerConfigurationId !== customerConfigurationId ||
        page.backend.kind !== backend.backend ||
        page.backend.backendId !== source ||
        page.items.length !== 1 ||
        item === undefined ||
        !same(item.variantRef, variantRef) ||
        item.outcome === 'CONFLICTING_BINDINGS' ||
        (item.outcome !== 'NO_STOCK_ITEM' &&
          (!same(item.stockItem.bindingRef, bindingRef) ||
            !same(item.stockItem.unitRef, unitRef) ||
            !same(item.stockItem.exactSelectionMeaning, exactSelectionMeaning)))
      ) {
        return yield* refuse('Conflicting reference stock binding');
      }
      return item;
    });
    const before = yield* readPage;
    const receipt = yield* Effect.gen(function* establishBinding() {
      const location = {
        displayName: 'OntOS Demo – referenční sklad',
        operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [`${source}:${customerConfigurationId}`] },
      } as const;
      // Replay the original tenant action receipts: neither a name nor a site key identifies a Location.
      const { stockLocation } = yield* client.call(
        'inventory',
        '/inventory/actions/create-stock-location',
        Schema.toEncoded(CreateStockLocationPayloadSchema),
        location,
        Schema.toEncoded(CreateStockLocationResultSchema),
        true,
      );
      if (
        stockLocation.ref.tenantId !== tenantId ||
        !Predicate.isTagged(stockLocation.lifecycle, 'ACTIVE') ||
        stockLocation.displayName !== location.displayName ||
        !same(stockLocation.operationalScope, location.operationalScope)
      ) {
        return yield* refuse('Unexpected reference stock location');
      }
      const { stockItem } = yield* client.call(
        'inventory',
        '/inventory/actions/register-stock-item',
        Schema.toEncoded(RegisterStockItemPayloadSchema),
        { exactSelectionMeaning, unitRef },
        Schema.toEncoded(RegisterStockItemResultSchema),
        true,
      );
      const { stockItemRef } = stockItem;

      if (
        stockItemRef.tenantId !== tenantId ||
        stockItem.lifecycle !== 'CURRENT' ||
        !same(stockItem.unitRef, unitRef) ||
        !same(stockItem.exactSelectionMeaning, exactSelectionMeaning) ||
        (before.outcome !== 'NO_STOCK_ITEM' && !same(before.stockItem.stockItemRef, stockItemRef))
      ) {
        return yield* refuse('Unexpected reference stock item');
      }
      const binding = yield* client.call(
        'inventory',
        '/inventory/actions/establish-catalog-to-stock-binding',
        Schema.toEncoded(EstablishCatalogToStockBindingPayloadSchema),
        {
          bindingRef,
          candidate: { catalogSelection, exactSelectionMeaning, stockItem },
          evidence: { authority: 'INVENTORY_BINDING_OWNER', ownerEvidenceRef: `${source}:${variantRef.resourceId}` },
        },
        Schema.toEncoded(EstablishCatalogToStockBindingResultSchema),
        true,
      );
      if (
        !same(binding.bindingRef, bindingRef) ||
        !same(binding.catalogSelection, catalogSelection) ||
        !same(binding.stockItemRef, stockItemRef) ||
        !same(binding.unitRef, unitRef) ||
        !same(binding.exactSelectionMeaning, exactSelectionMeaning)
      ) {
        return yield* refuse('Unexpected reference Catalog binding');
      }
      return { binding, stockItem, stockLocation };
    });
    const { stockItemRef } = receipt.stockItem;
    const scope = { customerConfigurationId, stockItemRef, stockLocationRef: receipt.stockLocation.ref, unitRef };
    const existing = 'positions' in before;
    const established = yield* Effect.gen(function* establishPosition() {
      if (
        existing &&
        (before.positions.length !== 1 || !same(before.positions[0].stockLocation.ref, receipt.stockLocation.ref))
      ) {
        return yield* refuse('Unrelated existing stock position');
      }
      const { stockPosition: initial } = yield* client.call(
        'inventory',
        '/inventory/actions/establish-stock-position',
        Schema.toEncoded(EstablishStockPositionPayloadSchema),
        { ownerConfigurationRef, scope },
        Schema.toEncoded(EstablishStockPositionResultSchema),
        true,
      );
      if (
        initial.revision !== 1 ||
        initial.lifecycle !== 'CURRENT' ||
        initial.ref.tenantId !== tenantId ||
        !same(initial.scope, scope) ||
        !Predicate.isTagged(initial.onHand, 'UNKNOWN') ||
        !same(initial.onHand.ownerConfigurationRef, ownerConfigurationRef)
      ) {
        return yield* refuse('Unexpected initial reference position');
      }
      const after = existing ? before : yield* readPage;
      if (
        !('positions' in after) ||
        !same(after.stockItem.stockItemRef, stockItemRef) ||
        after.positions.length !== 1 ||
        !same(after.positions[0].positionRef, initial.ref) ||
        !same(after.positions[0].stockLocation.ref, receipt.stockLocation.ref)
      ) {
        return yield* refuse('Reference position not uniquely established');
      }
      return { after, initial };
    });
    return yield* Effect.gen(function* verifyCurrentPosition() {
      const { after, initial } = established;
      const { evidence } = yield* client.call(
        'inventory',
        '/reads/current-stock-evidence-for-availability',
        Schema.toEncoded(CurrentStockEvidenceForAvailabilityRequestSchema),
        { positionRef: initial.ref },
        Schema.toEncoded(CurrentStockEvidenceForAvailabilityResponseSchema),
      );
      const { position, sourceEvidence } = evidence;
      const figure = after.positions[0].onHand;
      if (
        !same(evidence.binding, receipt.binding) ||
        !same(evidence.stockLocation, receipt.stockLocation) ||
        !same(evidence.stockItem, receipt.stockItem) ||
        !Predicate.isTagged(sourceEvidence, 'OWNER_MANAGED') ||
        !same(sourceEvidence.ownerConfiguration, configuration) ||
        !same(sourceEvidence.onHand, position.onHand) ||
        !same(position.ref, initial.ref) ||
        !same(position.scope, scope) ||
        position.lifecycle !== 'CURRENT' ||
        !same(position.onHand.ownerConfigurationRef, ownerConfigurationRef) ||
        !(
          (same(position, initial) &&
            same(figure, { _tag: 'NOT_ESTABLISHED', state: 'UNKNOWN' }) &&
            after.outcome === 'ON_HAND_UNKNOWN') ||
          (existing &&
            position.revision > 1 &&
            Predicate.isTagged(position.onHand, 'CURRENT') &&
            after.outcome === 'ON_HAND' &&
            same(after.total, position.onHand.quantity) &&
            same(figure, {
              _tag: 'OWNER_RECORDED',
              observedAt: position.onHand.observedAt,
              quantity: position.onHand.quantity,
            }))
        )
      ) {
        return yield* refuse('Reference position owner evidence mismatch');
      }
      return { ...receipt, configuration, position };
    });
  });
