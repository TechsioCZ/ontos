import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import { DateTime, Effect, Predicate } from 'effect';
import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesResponseSchema,
} from '../../packages/pricing-contracts/src/apis/current-supported-currencies.ts';
import {
  CurrentPricesByIdentityRequestSchema,
  CurrentPricesByIdentityResponseSchema,
} from '../../verticals/pricing/shared/apis/current-prices-by-identity.ts';
import {
  GrantExternalPriceSourceAuthorityPayloadSchema,
  GrantExternalPriceSourceAuthorityResultSchema,
} from '../../verticals/pricing/shared/actions/grant-external-price-source-authority.ts';
import {
  DefinePricePayloadSchema,
  DefinePriceResultSchema,
} from '../../verticals/pricing/shared/actions/define-price.ts';
import {
  RevisePricePayloadSchema,
  RevisePriceResultSchema,
} from '../../verticals/pricing/shared/actions/revise-price.ts';
import {
  InventoryBackendConfigurationCurrentRequestSchema,
  InventoryBackendConfigurationCurrentResponseSchema,
} from '../../verticals/inventory/shared/apis/inventory-backend-configuration-current.ts';
import {
  StockLocationDetailRequestSchema,
  StockLocationDetailResponseSchema,
} from '../../verticals/inventory/shared/apis/stock-location-detail.ts';
import {
  CatalogVariantOnHandPageRequestSchema,
  CatalogVariantOnHandPageResponseSchema,
} from '../../verticals/inventory/shared/apis/catalog-variant-on-hand-page.ts';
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
  RecordOpeningCountPayloadSchema,
  RecordOpeningCountResultSchema,
} from '../../verticals/inventory/shared/actions/record-opening-count.ts';
import {
  CatalogPagePricesRequestSchema,
  CatalogPagePricesResponseSchema,
} from '../../packages/pricing-contracts/src/apis/catalog-page-prices.ts';
import {
  ManageQuantityTierPayloadSchema,
  ManageQuantityTierResultSchema,
} from '../../verticals/pricing/shared/actions/manage-quantity-tier.ts';
import {
  ProductImportStateRequestSchema,
  ProductImportStateResponseSchema,
} from '../../verticals/catalog/shared/apis/product-import-state.ts';
import {
  ProductUnitsByCodeRequestSchema,
  ProductUnitsByCodeResponseSchema,
} from '../../verticals/catalog/shared/apis/product-units-by-code.ts';
import { fail } from './owner.mts';
import type { Owners, Selection } from './owner.mts';
import type { Form } from './source.mts';

const inventoryModule = 'commerce.inventory';
const inventory = 'inventory';
const pricing = 'pricing';
export interface Target {
  readonly customerConfigurationId: string;
  readonly locationId: string;
  readonly marketId: string;
}
export const commerce = (api: Owners, { customerConfigurationId, locationId, marketId }: Target) =>
  Effect.gen(function* commerceProgram() {
    const { currency, ref, tenantId } = api;
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const currencies = yield* api.read(
      pricing,
      'current-supported-currencies',
      CurrentSupportedCurrenciesRequestSchema,
      { effectiveAt: observedAt, tenantId },
      CurrentSupportedCurrenciesResponseSchema,
    );
    if (!('supportedCurrencies' in currencies) || !currencies.supportedCurrencies.includes(currency)) {
      return yield* fail('Unsupported Pricing currency.');
    }
    const stockLocationRef = ref(inventoryModule, 'commerce.inventory.stock-location', locationId);
    const { configuration } = yield* api.read(
      inventory,
      'inventory-backend-configuration-current',
      InventoryBackendConfigurationCurrentRequestSchema,
      { customerConfigurationId },
      InventoryBackendConfigurationCurrentResponseSchema,
    );
    const { stockLocation } = yield* api.read(
      inventory,
      'stock-location-detail',
      StockLocationDetailRequestSchema,
      { stockLocationRef },
      StockLocationDetailResponseSchema,
    );
    if (
      configuration.tenantId !== tenantId ||
      configuration.customerConfigurationId !== customerConfigurationId ||
      configuration.selection.backend !== 'ontos_wms' ||
      !Predicate.isTagged(stockLocation.lifecycle, 'ACTIVE') ||
      stockLocation.ref.resourceId !== locationId
    ) {
      return yield* fail('Expected OntOS WMS and an active stock location.');
    }
    return {
      customerConfigurationId,
      marketId,
      observedAt,
      ownerConfigurationRef: ref(
        inventoryModule,
        'commerce.inventory.inventory-backend-configuration',
        configuration.configurationId,
      ),
      stockLocationRef,
    };
  });
type Context = Effect.Success<ReturnType<typeof commerce>>;
interface TargetForm {
  readonly item: Form;
  readonly selection: Selection;
  readonly unitRef: ReturnType<Owners['unit']>;
}

const decimalMinor = (amount: number) =>
  `${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, '0')}`.replace(/0{1,2}$/u, '').replace(/\.$/u, '');
export const price = (
  api: Owners,
  { marketId, observedAt }: Context,
  { item, selection, unitRef }: TargetForm,
  updatedAt: string,
  existing: boolean,
) =>
  Effect.gen(function* syncPrice() {
    const { currency, id, legalEntityId, namespace, reason, ref, source } = api;
    const authority = { sourceAuthorityRef: `${namespace}-merchandise`, sourceAuthorityVersion: '1' };
    const mapping = { mappingContractRef: `${namespace}-${currency}-net`, mappingContractVersion: '1' };

    const unitBasis = { quantity: '1', unitRef };
    const identityKey = {
      catalogSelection: selection,
      commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId: legalEntityId },
      currencyCode: currency,
      priceGroupSelector: { kind: 'NO_GROUP' },
      unitBasis,
    } as const;
    const current = existing
      ? (yield* api.read(
          pricing,
          'current-prices-by-identity',
          CurrentPricesByIdentityRequestSchema,
          { keys: [identityKey] },
          CurrentPricesByIdentityResponseSchema,
        )).results[0]
      : undefined;
    const priceRef = ref('commerce.pricing', 'commerce.pricing.price', id(`price:${marketId}:${item.key}`));
    if (
      (existing && !current) ||
      current?.outcome === 'NO_CURRENT' ||
      (current?.outcome === 'CURRENT' && (current.priceRef.resourceId !== priceRef.resourceId || current.future.length))
    ) {
      return yield* fail(`Price scope conflict: ${item.key}.`);
    }
    const monetaryAmount = { amount: decimalMinor(item.priceMinor), currencyCode: currency };
    const assertion = {
      mapping,
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
      sourceAssertionId: id(`assertion:${priceRef.resourceId}:${updatedAt}:${item.priceMinor}`),
      sourceAuthority: authority,
      sourceRecord: {
        sourceChangeCorrelation: `${item.key}:${updatedAt}`,
        sourceRecordRef: item.key,
        sourceRecordVersion: updatedAt,
        sourceSystem: { ownerModuleId: source.issuerId, sourceSystemRef: legalEntityId },
      },
      timing: { importedAt: observedAt, ownerBusinessEffectiveAt: observedAt, sourceEffectiveAt: updatedAt },
    } as const;
    if (current?.outcome === 'CURRENT') {
      const {
        definition: { revision },
        effectivePeriod,
        provenance,
      } = current.current;
      if (
        provenance.kind !== 'SOURCE_ASSERTION' ||
        provenance.sourceSystem.ownerModuleId !== source.issuerId ||
        provenance.sourceSystem.sourceSystemRef !== legalEntityId ||
        provenance.sourceRecordRef !== item.key
      ) {
        return yield* fail(`Foreign price: ${item.key}.`);
      }
      if (priceDecimalValuesEqual(revision.monetaryAmount.amount, monetaryAmount.amount)) {
        return yield* Effect.void;
      }
      if (provenance.sourceRecordVersion >= updatedAt) {
        return yield* fail(`Stale price: ${item.key}.`);
      }
      yield* api.write(
        pricing,
        'revise-price',
        RevisePricePayloadSchema,
        {
          effectiveFrom: observedAt,
          expectedCurrent: {
            effectivePeriod,
            priceRef,
            revision: revision.revision,
            revisionId: revision.revisionId,
            scheduleRevision: current.scheduleRevision,
          },
          intent: 'VALUE_ONLY_CURRENT',
          monetaryAmount,
          priceRef,
          reason,
          sourceAssertion: {
            ...assertion,
            lineage: { kind: 'SUPERSESSION', reason, supersededSourceAssertionId: provenance.sourceAssertionId },
          },
        },
        RevisePriceResultSchema,
      );
      return yield* Effect.void;
    }
    yield* api.write(
      pricing,
      'grant-external-price-source-authority',
      GrantExternalPriceSourceAuthorityPayloadSchema,
      {
        authority,
        effectivePeriod: { effectiveFrom: updatedAt },
        exactIdentityKey: identityKey,
        mapping,
        reason,
        verificationRef: item.key,
      },
      GrantExternalPriceSourceAuthorityResultSchema,
    );
    const receipt = yield* api.write(
      pricing,
      'define-price',
      DefinePricePayloadSchema,
      {
        effectiveFrom: observedAt,
        identityKey,
        monetaryAmount,
        priceRef,
        reason,
        sourceAssertion: { ...assertion, lineage: { kind: 'INITIAL' } },
      },
      DefinePriceResultSchema,
    );
    if (receipt && receipt.outcome !== 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
      return yield* fail(`Price not accepted: ${item.key} (${receipt.outcome}).`);
    }
    return yield* Effect.void;
  });

const inventoryFor = (
  api: Owners,
  { customerConfigurationId }: Context,
  { item, selection }: TargetForm,
  existing: boolean,
) =>
  Effect.gen(function* readInventory() {
    const { id, ref } = api;
    const { variantRef } = selection;
    const exactSelectionMeaning = { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' } as const;
    const bindingRef = ref(inventoryModule, 'commerce.inventory.catalog-to-stock-binding', id(`binding:${item.key}`));
    const page = existing
      ? yield* api.read(
          inventory,
          'catalog-variant-on-hand-page',
          CatalogVariantOnHandPageRequestSchema,
          { customerConfigurationId, variantRefs: [variantRef] },
          CatalogVariantOnHandPageResponseSchema,
        )
      : undefined;
    const current = page?.items[0];
    if (
      (existing &&
        (page?.customerConfigurationId !== customerConfigurationId ||
          page.backend.kind !== 'ontos_wms' ||
          current?.variantRef.resourceId !== variantRef.resourceId)) ||
      current?.outcome === 'CONFLICTING_BINDINGS'
    ) {
      return yield* fail(`Inventory scope conflict: ${item.key}.`);
    }
    return { bindingRef, current, exactSelectionMeaning };
  });

const bindStock = (
  api: Owners,
  context: Context,
  form: TargetForm,
  found: Effect.Success<ReturnType<typeof inventoryFor>>,
) =>
  Effect.gen(function* bindStockItem() {
    const { id, ref } = api;
    const { item, selection, unitRef } = form;
    const { observedAt } = context;
    const { bindingRef, current, exactSelectionMeaning } = found;
    let stockItemRef;
    if (!current || current.outcome === 'NO_STOCK_ITEM') {
      const registered = yield* api.write(
        inventory,
        'register-stock-item',
        RegisterStockItemPayloadSchema,
        { exactSelectionMeaning, unitRef },
        RegisterStockItemResultSchema,
      );
      stockItemRef =
        registered?.stockItem.stockItemRef ??
        ref(inventoryModule, 'commerce.inventory.stock-item', id(`plan:stock:${item.key}`));
      const stockItem = registered?.stockItem ?? {
        createdAt: observedAt,
        exactSelectionMeaning,
        lifecycle: 'CURRENT' as const,
        retiredAt: null,
        revision: 1,
        stockItemRef,
        unitRef,
      };
      yield* api.write(
        inventory,
        'establish-catalog-to-stock-binding',
        EstablishCatalogToStockBindingPayloadSchema,
        {
          bindingRef,
          candidate: { catalogSelection: selection, exactSelectionMeaning, stockItem },
          evidence: { authority: 'INVENTORY_BINDING_OWNER', ownerEvidenceRef: item.key },
        },
        EstablishCatalogToStockBindingResultSchema,
      );
    } else {
      if (
        current.stockItem.bindingRef.resourceId !== bindingRef.resourceId ||
        current.stockItem.unitRef.resourceId !== unitRef.resourceId ||
        current.stockItem.exactSelectionMeaning.id !== exactSelectionMeaning.id
      ) {
        return yield* fail(`Foreign inventory binding: ${item.key}.`);
      }
      ({ stockItemRef } = current.stockItem);
    }
    return stockItemRef;
  });

/** A migration is an opening balance, not a physical movement. Never overwrite subsequent WMS activity. */
export const stock = (api: Owners, context: Context, form: TargetForm, existing: boolean) =>
  Effect.gen(function* syncStock() {
    const { id, ref } = api;
    const { customerConfigurationId, ownerConfigurationRef, stockLocationRef } = context;
    const { item, unitRef } = form;
    const found = yield* inventoryFor(api, context, form, existing);
    const { current } = found;
    const stockItemRef = yield* bindStock(api, context, form, found);
    let positionRef;
    if (current?.outcome === 'ON_HAND' || current?.outcome === 'ON_HAND_UNKNOWN') {
      const [position] = current.positions;
      if (current.positions.length !== 1 || position.stockLocation.ref.resourceId !== stockLocationRef.resourceId) {
        return yield* fail(`Unexpected stock location: ${item.key}.`);
      }
      if (
        Predicate.isTagged(position.onHand, 'OWNER_RECORDED') &&
        position.onHand.quantity.amount === String(item.stockOnHand)
      ) {
        return yield* Effect.void;
      }
      if (!Predicate.isTagged(position.onHand, 'NOT_ESTABLISHED') || position.onHand.state !== 'UNKNOWN') {
        return yield* fail(
          `Existing WMS balance differs: ${item.key}. Reconcile with Inventory; no movement invented.`,
        );
      }
      ({ positionRef } = position);
    } else {
      const established = yield* api.write(
        inventory,
        'establish-stock-position',
        EstablishStockPositionPayloadSchema,
        { ownerConfigurationRef, scope: { customerConfigurationId, stockItemRef, stockLocationRef, unitRef } },
        EstablishStockPositionResultSchema,
      );
      positionRef =
        established?.stockPosition.ref ??
        ref(inventoryModule, 'commerce.inventory.stock-position', id(`plan:position:${item.key}`));
    }
    const receipt = yield* api.write(
      inventory,
      'record-opening-count',
      RecordOpeningCountPayloadSchema,
      {
        countId: id(`opening:${positionRef.resourceId}`),
        countReference: item.key,
        customerConfigurationId,
        expectedPositionRevision: 1,
        observedAt: DateTime.formatIso(yield* DateTime.now),
        positionRef,
        quantity: { amount: String(item.stockOnHand), unitRef },
        stockItemRef,
        stockLocationRef,
      },
      RecordOpeningCountResultSchema,
    );
    if (receipt?.outcome === 'RECONCILIATION_REQUIRED') {
      return yield* fail(`Inventory requires reconciliation: ${item.key}.`);
    }
    return yield* Effect.void;
  });

const tierBasis = (api: Owners, { item, selection, unitRef }: TargetForm, existing: boolean) =>
  Effect.gen(function* quantityBasis() {
    const { productRef, variantRef: targetRef } = selection;
    // A new dry-run unit and target each start at revision one. Never submit a guessed revision.
    if (!api.apply && !existing) {
      return { targetDivisibilityRevision: 1, targetRef, unitRef, unitRuleRevision: 1 };
    }
    const state = yield* api.read(
      'catalog',
      'product-import-state',
      ProductImportStateRequestSchema,
      { productRef },
      ProductImportStateResponseSchema,
    );
    const unit = state.variants.find((entry) => entry.variantRef.resourceId === targetRef.resourceId)?.unit;
    const { units } = yield* api.read(
      'catalog',
      'product-units-by-code',
      ProductUnitsByCodeRequestSchema,
      { codes: [item.unit] },
      ProductUnitsByCodeResponseSchema,
    );
    const rule = units.find((entry) => entry.unitRef.resourceId === unitRef.resourceId);
    if (!unit || !rule || unit.unitRef.resourceId !== unitRef.resourceId || rule.lifecycle !== 'ACTIVE') {
      return yield* fail(`Missing Catalog tier basis: ${item.key}.`);
    }
    return { targetDivisibilityRevision: unit.revision, targetRef, unitRef, unitRuleRevision: rule.ruleRevision };
  });

/** Never overwrite a tier: the staff price page does not attest a revision or a source for an existing tier. */
export const quantityTiers = (api: Owners, context: Context, form: TargetForm, existing: boolean) =>
  Effect.gen(function* syncTiers() {
    const { item, selection, unitRef } = form;
    const requested = (item.priceTiers ?? []).filter((tier) => tier.minimumQuantity > 1);
    if (!requested.length) {
      return yield* Effect.void;
    }
    const { marketId, observedAt } = context;
    const priceRef = api.ref('commerce.pricing', 'commerce.pricing.price', api.id(`price:${marketId}:${item.key}`));
    const priceUnitBasis = { quantity: '1', unitRef };
    const current = new Map<number, string>();
    if (existing) {
      const result = yield* api.read(
        pricing,
        'catalog-page-prices',
        CatalogPagePricesRequestSchema,
        {
          channelId: 'B2C',
          currencyCode: api.currency,
          items: [{ catalogSelection: selection, unitBasis: priceUnitBasis }],
          marketId,
        },
        CatalogPagePricesResponseSchema,
      );
      const found = 'prices' in result ? result.prices[0] : undefined;
      if (
        !found ||
        !('quantityTiers' in found) ||
        found.priceRef.resourceId !== priceRef.resourceId ||
        !('tiers' in found.quantityTiers)
      ) {
        return yield* fail(`Cannot verify current tiers: ${item.key}.`);
      }
      for (const row of found.quantityTiers.tiers) {
        current.set(Number(row.thresholdQuantity), row.unitPrice.amount);
      }
    }
    const pending = requested.filter((tier) => !current.has(tier.minimumQuantity));
    if (
      new Set(requested.map((tier) => tier.minimumQuantity)).size !== requested.length ||
      current.size + pending.length !== requested.length
    ) {
      return yield* fail(`Tier set conflict: ${item.key}.`);
    }
    for (const tier of requested) {
      const previous = current.get(tier.minimumQuantity);
      if (previous !== undefined && !priceDecimalValuesEqual(previous, decimalMinor(tier.priceExcludingVatMinor))) {
        return yield* fail(`Existing tier differs: ${item.key}.`);
      }
    }
    if (!pending.length) {
      return yield* Effect.void;
    }
    const catalogQuantityBasis = yield* tierBasis(api, form, existing);
    for (const tier of pending) {
      yield* api.write(
        pricing,
        'manage-quantity-tier',
        ManageQuantityTierPayloadSchema,
        {
          effectivePeriod: { effectiveFrom: observedAt, effectiveTo: null },
          expectedState: { state: 'ABSENT' },
          identityKey: {
            priceRef,
            quantityBasis: { catalogQuantityBasis, priceUnitBasis },
            thresholdQuantity: String(tier.minimumQuantity),
          },
          intent: 'DEFINE',
          reason: api.reason,
          resultingUnitPrice: { amount: decimalMinor(tier.priceExcludingVatMinor), currencyCode: api.currency },
        },
        ManageQuantityTierResultSchema,
      );
    }
    return yield* Effect.void;
  });
