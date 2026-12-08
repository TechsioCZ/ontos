#!/usr/bin/env node
import {
  GovernVariantAxesPayloadSchema,
  GovernVariantAxesResultSchema,
} from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import {
  ConfirmVariantCombinationPayloadSchema,
  ConfirmVariantCombinationResultSchema,
} from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetProductLocalizedFactsResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import {
  UpdateProductPayloadSchema,
  UpdateProductResultSchema,
} from '../../verticals/catalog/shared/actions/update-product.ts';
import {
  SetProductUnitTargetDivisibilityPayloadSchema,
  SetProductUnitTargetDivisibilityResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import {
  DecideProductTypeUnnecessaryPayloadSchema,
  DecideProductTypeUnnecessaryResultSchema,
} from '../../verticals/catalog/shared/actions/decide-product-type-unnecessary.ts';
import { TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import { NodeServices } from '@effect/platform-node';
import {
  Config,
  Console,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schedule,
  Schema,
} from 'effect';
import { FetchHttpClient } from 'effect/http';
import path from 'node:path';

import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
} from '../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import {
  StorefrontApplicationsRequestSchema,
  StorefrontApplicationsResponseSchema,
} from '../../verticals/storefront-registry/shared/apis/storefront-applications.ts';
import {
  CreateMarketPayloadSchema,
  CreateMarketResultSchema,
  AssociateStorefrontPayloadSchema,
  StorefrontAssociationResultSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import {
  CurrentMarketCatalogRequestSchema,
  CurrentMarketCatalogResponseSchema,
} from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import {
  CreatePaymentTermPayloadSchema,
  CreatePaymentTermResultSchema,
} from '../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import {
  PaymentTermHistoryRequestSchema,
  PaymentTermHistoryResponseSchema,
} from '../../verticals/payment-term-catalog/shared/apis/payment-term-history.ts';
import {
  CreatePriceGroupPayloadSchema,
  CreatePriceGroupResultSchema,
} from '../../verticals/price-group-catalog/shared/actions/create-price-group.ts';
import {
  PriceGroupCatalogHeadRequestSchema,
  PriceGroupCatalogHeadResponseSchema,
} from '../../verticals/price-group-catalog/shared/apis/price-group-catalog-head.ts';
import {
  CreateProductPayloadSchema,
  CreateProductResultSchema,
} from '../../verticals/catalog/shared/actions/create-product.ts';
import { AssignSkuPayloadSchema, AssignSkuResultSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import {
  CreateProductUnitPayloadSchema,
  CreateProductUnitResultSchema,
} from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import {
  ProductDetailRequestSchema,
  ProductDetailResponseSchema,
} from '../../verticals/catalog/shared/apis/product-detail.ts';
import { SkuLookupRequestSchema, SkuLookupResponseSchema } from '../../verticals/catalog/shared/apis/sku-lookup.ts';
import {
  DefinePricePayloadSchema,
  DefinePriceResultSchema,
} from '../../verticals/pricing/shared/actions/define-price.ts';
import {
  GrantExternalPriceSourceAuthorityPayloadSchema,
  GrantExternalPriceSourceAuthorityResultSchema,
} from '../../verticals/pricing/shared/actions/grant-external-price-source-authority.ts';
import {
  SetSupportedCurrenciesPayloadSchema,
  SetSupportedCurrenciesResultSchema,
} from '../../verticals/pricing/shared/actions/set-supported-currencies.ts';
import {
  PriceScheduleRequestSchema,
  PriceScheduleResponseSchema,
} from '../../verticals/pricing/shared/apis/price-schedule.ts';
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
import {
  CreateRulePayloadSchema,
  CreateRuleResultSchema,
} from '../../verticals/assortment/shared/actions/create-rule.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
} from '../../verticals/assortment/shared/actions/create-applicability-binding.ts';
import {
  ConfigurationRequestSchema,
  ConfigurationResponseSchema,
} from '../../verticals/assortment/shared/apis/configuration.ts';
import {
  PriceGroupDefinitionRequestSchema,
  PriceGroupDefinitionResponseSchema,
} from '../../packages/price-group-catalog-contracts/src/apis/price-group-definition.ts';
import { akrosDemoLegalEntityId, demoId, demoTenantId } from './fixture-ids.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { resetChildEnvironment, resetEnvironment } from '../siampark/reset-configuration.mts';
import { localCommerceOperator, openCommerceSession } from './local-commerce-flow-shell.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient, SeedWriteCheckpoint } from './seed-client.mts';
import { connectHttpTenant, runTaxBaseline } from './seed-tax-baseline.mts';

const source = 'local-commerce-catalog-v1';
const reason = 'Fiktivní sortiment pro místní prodejní demo';
const effectiveFrom = '2026-10-01T00:00:00.000Z';
const id = (key: string) => demoId(source, key);
const fail = (message: string) => new DemoSeedError({ reason: message });
const ref = <const M extends string, const T extends string>(moduleId: M, resourceType: T, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: demoTenantId,
});
const seller = ref('core.identity', 'core.identity.legal-entity', akrosDemoLegalEntityId);
const marketAudience = 'commerce-market-catalog';
const market = ref('commerce.market-catalog', 'commerce.market-catalog.market', id('market-cz'));
const storefrontAppId = 'local-dilna-storefront';
const inventory = 'inventory';
const catalogAudience = 'catalog';
const pricingAudience = 'pricing';
const customerConfigurationId = `${source}:${akrosDemoLegalEntityId}`;
const inventoryModule = 'commerce.inventory';
const catalogModule = 'commerce.catalog';
const backend = ref(inventoryModule, 'commerce.inventory.inventory-backend-configuration', id('backend'));
const unitRef = ref(catalogModule, 'commerce.catalog.product-unit', id('unit-piece'));
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const localCommerceProducts = [
  {
    description: 'Olejovaná police z jasanového dřeva s ukrytými konzolami.',
    name: 'Jasanová nástěnná police 40 cm',
    netCzk: '690',
    sku: 'LOCAL-JASAN-400',
  },
  {
    description: 'Skládací košík z přírodního lnu s vyjímatelnou výztuhou.',
    name: 'Lněný úložný košík 30 cm',
    netCzk: '320',
    sku: 'LOCAL-LEN-30',
  },
  {
    description: 'Kameninový hrnek s matnou šalvějovou glazurou, objem 350 ml.',
    name: 'Kameninový hrnek 350 ml – šalvěj',
    netCzk: '215',
    sku: 'LOCAL-HRNEK-350',
  },
  {
    description: 'Tři ocelové věšáky s práškovou barvou v odstínu grafit.',
    name: 'Nástěnné háčky – sada 3 ks',
    netCzk: '285',
    sku: 'LOCAL-HACEK-3',
  },
  {
    description: 'Oboustranné bukové prkénko s drážkou na odkapávání.',
    name: 'Bukové servírovací prkénko 32 cm',
    netCzk: '365',
    sku: 'LOCAL-BUK-320',
  },
  {
    description: 'Stolní květináč z probarvené kameniny s odkapávací miskou.',
    name: 'Květináč s miskou 14 cm – terakota',
    netCzk: '245',
    sku: 'LOCAL-KVETINAC-140',
  },
];

// Native exact-retry keys survive interrupted runs without inventing owner-assigned resource IDs.
const ActionIdentity = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String]));
export const localCommerceActionKey: SeedWriteCheckpoint = (audience, route, payload) =>
  Schema.encodeEffect(ActionIdentity)([audience, route, payload]).pipe(
    Effect.map(id),
    Effect.mapError(() => fail('Cannot encode local fixture action identity.')),
  );

const read = <P extends Schema.Top, R extends Schema.Top>(
  client: SeedClient,
  audience: string,
  slug: string,
  request: P,
  input: P['Encoded'],
  response: R,
) =>
  Effect.gen(function* readOwner() {
    const requestWire = Schema.toEncoded(request);
    const payload = yield* Schema.decodeUnknownEffect(requestWire)(input);
    return yield* client.call(audience, `/reads/${slug}`, requestWire, payload, Schema.toEncoded(response));
  });

const action = <P extends Schema.Top, R extends Schema.Top>(
  client: SeedClient,
  audience: string,
  slug: string,
  request: P,
  input: P['Encoded'],
  response: R,
  references: readonly string[] = [],
) =>
  Effect.gen(function* runOwnerAction() {
    const requestWire = Schema.toEncoded(request);
    const payload = yield* Schema.decodeUnknownEffect(requestWire)(input);
    return yield* client.call(
      audience,
      `/${audience}/actions/${slug}`,
      requestWire,
      payload,
      Schema.toEncoded(response),
      true,
      references,
    );
  });

const seedMarket = (client: SeedClient) =>
  Effect.gen(function* establishMarket() {
    const storefront = 'storefront-registry';
    const readApps = now.pipe(
      Effect.flatMap((at) =>
        read(
          client,
          storefront,
          'storefront-applications',
          StorefrontApplicationsRequestSchema,
          { at },
          StorefrontApplicationsResponseSchema,
        ),
      ),
    );
    const existing = (yield* readApps).applications.find((app) => app.storefrontAppId === storefrontAppId);
    if (existing === undefined) {
      yield* action(
        client,
        storefront,
        'register-storefront-application',
        RegisterStorefrontApplicationPayloadSchema,
        {
          allowedChannels: ['B2C'],
          effectiveInterval: { effectiveFrom },
          lifecycle: 'ACTIVE',
          reason,
          storefrontAppId,
        },
        RegisterStorefrontApplicationResultSchema,
      );
    } else if (
      existing.lifecycle !== 'ACTIVE' ||
      existing.allowedChannels.length !== 1 ||
      !existing.allowedChannels.includes('B2C') ||
      existing.effectiveInterval.effectiveFrom !== effectiveFrom ||
      existing.effectiveInterval.effectiveTo !== undefined
    ) {
      return yield* fail('Existing local storefront registration differs from the active B2C fixture.');
    }
    const { definitionRevisionRef } = yield* action(
      client,
      marketAudience,
      'create-market',
      CreateMarketPayloadSchema,
      {
        channels: ['B2C'],
        effectivePeriod: { startsAt: effectiveFrom },
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: 'LOCAL-DILNA-CZ',
        marketId: market.resourceId,
        purpose: reason,
        reason,
        sellingLegalEntityRef: seller,
        supportedLocales: ['cs'],
      },
      CreateMarketResultSchema,
    );
    yield* action(
      client,
      marketAudience,
      'associate-storefront',
      AssociateStorefrontPayloadSchema,
      {
        associationId: id('market-storefront'),
        channel: 'B2C',
        effectivePeriod: { startsAt: effectiveFrom },
        expectedMarketDefinitionRevisionRef: definitionRevisionRef,
        marketRef: market,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: source },
        reason,
        sellingLegalEntityRef: seller,
        storefrontRef: { appId: storefrontAppId, tenantId: demoTenantId },
      },
      StorefrontAssociationResultSchema,
    ).pipe(
      Effect.retry({
        schedule: Schedule.spaced('2 seconds'),
        times: 15,
        while: (error) => Schema.is(DemoSeedError)(error) && error.reason.includes(' HTTP 403 '),
      }),
    );
    const at = yield* now;
    const apps = yield* readApps;
    const catalog = yield* read(
      client,
      marketAudience,
      'current-market-catalog',
      CurrentMarketCatalogRequestSchema,
      { at },
      CurrentMarketCatalogResponseSchema,
    );
    if (
      !apps.applications.some((app) => app.storefrontAppId === storefrontAppId) ||
      !catalog.markets.some((entry) => entry.marketRef.resourceId === market.resourceId) ||
      !catalog.associations.some(
        (entry) =>
          entry.marketRef.resourceId === market.resourceId &&
          entry.storefrontRef.appId === storefrontAppId &&
          entry.channel === 'B2C',
      )
    ) {
      return yield* fail('Local CZ market and B2C storefront association were not visible in owner reads.');
    }
    return { market: market.resourceId, storefront: storefrontAppId };
  });

const seedPaymentTerm = (client: SeedClient) =>
  Effect.gen(function* establishPaymentTerm() {
    const audience = 'payment-term-catalog';
    const code = 'LOCAL_NET_14';
    const { paymentTermRef } = yield* action(
      client,
      audience,
      'create-payment-term',
      CreatePaymentTermPayloadSchema,
      {
        activeFrom: effectiveFrom,
        code,
        description: 'Čtrnáct kalendářních dní od vystavení faktury.',
        name: 'Splatnost 14 dní',
        reason,
        semantics: {
          calculationRuleVersion: 2,
          calendarRule: 'CALENDAR_DAYS',
          days: 14,
          dueDateAnchor: 'INVOICE_ISSUE_DATE',
          kind: 'NET_DAYS',
        },
      },
      CreatePaymentTermResultSchema,
    );
    const history = yield* read(
      client,
      audience,
      'payment-term-history',
      PaymentTermHistoryRequestSchema,
      { paymentTermRef },
      PaymentTermHistoryResponseSchema,
    );
    if (
      !history.revisions.some(
        (revision) =>
          revision.code === code && revision.semantics.kind === 'NET_DAYS' && revision.semantics.days === 14,
      )
    ) {
      return yield* fail('The 14-day term was not visible in Payment Term History.');
    }
    return paymentTermRef.resourceId;
  });

// The catalog fence is part of the exact request. Never refresh it after an interrupted dispatch.
const seedPriceGroup = (client: SeedClient, checkpointDirectory: string) =>
  Effect.gen(function* establishPriceGroup() {
    const fs = yield* FileSystem.FileSystem;
    const audience = 'price-group-catalog';
    const file = path.join(checkpointDirectory, 'price-group-activation.json');
    const checkpoint = Schema.fromJsonString(
      Schema.Struct({
        catalogRevision: PriceGroupCatalogHeadResponseSchema.fields.catalogRevision,
        startsAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
      }),
    );
    let intent;
    if (yield* fs.exists(file)) {
      intent = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(checkpoint)));
    } else {
      const head = yield* read(
        client,
        audience,
        'price-group-catalog-head',
        PriceGroupCatalogHeadRequestSchema,
        {},
        PriceGroupCatalogHeadResponseSchema,
      );
      yield* fs.makeDirectory(checkpointDirectory, { mode: 0o700, recursive: true });
      intent = { ...head, startsAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 5 })) };
      yield* fs.writeFileString(file, yield* Schema.encodeEffect(checkpoint)(intent), { flag: 'wx', mode: 0o600 });
    }
    const businessCode = 'LOCAL_WORKSHOP';
    const { identity } = yield* action(
      client,
      audience,
      'create-price-group',
      CreatePriceGroupPayloadSchema,
      {
        businessCode,
        classificationPurpose: 'Velkoobchodní odběratelé z dílen',
        compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }],
        description: 'Fiktivní cenová skupina místního dema',
        displayName: 'Partnerské dílny',
        effectiveFrom: intent.startsAt,
        effectiveTo: null,
        expectedCatalogRevision: intent.catalogRevision,
        reason,
      },
      CreatePriceGroupResultSchema,
    );
    const delay =
      DateTime.toEpochMillis(DateTime.makeUnsafe(intent.startsAt)) - DateTime.toEpochMillis(yield* DateTime.now);
    if (delay > 0) {
      yield* Effect.sleep(delay);
    }
    const observed = yield* read(
      client,
      audience,
      'price-group-definition',
      PriceGroupDefinitionRequestSchema,
      {
        priceGroupRef: identity.priceGroupRef,
        trustedOperationAt: yield* now,
      },
      PriceGroupDefinitionResponseSchema,
    );
    if (observed.selection !== 'CURRENT' || observed.identity.businessCode !== businessCode) {
      return yield* fail('The local wholesale price group was not current.');
    }
    return observed.identity.priceGroupRef.resourceId;
  });

const seedProduct = (client: SeedClient, spec: (typeof localCommerceProducts)[number]) =>
  Effect.gen(function* establishProduct() {
    const audience = catalogAudience;
    const {
      product: { productRef, revision },
      variantId,
    } = yield* action(
      client,
      audience,
      'create-product',
      CreateProductPayloadSchema,
      {
        description: spec.description,
        name: spec.name,
        reason,
        variantId: id(`variant:${spec.sku}`),
      },
      CreateProductResultSchema,
    );
    const variantRef = ref(catalogModule, 'commerce.catalog.variant', variantId);
    const evidenceRefs: readonly [string] = [source];
    const { axisRevision } = yield* action(
      client,
      audience,
      'govern-variant-axes',
      GovernVariantAxesPayloadSchema,
      {
        axes: [],
        classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      GovernVariantAxesResultSchema,
    );
    const { variantRevision } = yield* action(
      client,
      audience,
      'confirm-variant-combination',
      ConfirmVariantCombinationPayloadSchema,
      {
        evidenceRefs,
        expectedAxisRevision: axisRevision,
        expectedVariantRevision: 1,
        productRef,
        reason,
        variantRef,
      },
      ConfirmVariantCombinationResultSchema,
    );
    if (variantRevision === undefined) {
      return yield* fail(`Catalog did not return a confirmed Variant revision for ${spec.sku}.`);
    }
    yield* action(
      client,
      audience,
      'set-product-localized-facts',
      SetProductLocalizedFactsPayloadSchema,
      {
        evidenceRefs,
        expectedRevision: 0,
        facts: { description: spec.description, name: spec.name },
        locale: 'cs',
        productRef,
        reason,
      },
      SetProductLocalizedFactsResultSchema,
    );
    const activated = yield* action(
      client,
      audience,
      'update-product',
      UpdateProductPayloadSchema,
      {
        expectedRevision: revision,
        productRef,
        reason,
        targetLifecycle: 'ACTIVE',
      },
      UpdateProductResultSchema,
    );
    yield* action(
      client,
      audience,
      'set-product-unit-target-divisibility',
      SetProductUnitTargetDivisibilityPayloadSchema,
      {
        divisible: false,
        evidenceRefs,
        expectedSources: {
          product: { resourceRef: productRef, revision: activated.product.revision },
          variant: { resourceRef: variantRef, revision: variantRevision },
        },
        reason,
        target: { targetId: variantId, targetType: variantRef.resourceType, tenantId: demoTenantId, unit: unitRef },
      },
      SetProductUnitTargetDivisibilityResultSchema,
    );
    yield* action(
      client,
      audience,
      'decide-product-type-unnecessary',
      DecideProductTypeUnnecessaryPayloadSchema,
      {
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: activated.product.revision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variantId}:${variantRevision}`],
        productRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      },
      DecideProductTypeUnnecessaryResultSchema,
    );
    yield* action(
      client,
      audience,
      'assign-sku',
      AssignSkuPayloadSchema,
      {
        code: spec.sku,
        evidenceRefs: [source],
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId: demoTenantId, variantId },
      },
      AssignSkuResultSchema,
    );
    const { localized, product } = yield* read(
      client,
      audience,
      'product-detail',
      ProductDetailRequestSchema,
      { locale: 'cs', productRef },
      ProductDetailResponseSchema,
    );
    const sku = yield* read(
      client,
      audience,
      'sku-lookup',
      SkuLookupRequestSchema,
      { code: spec.sku },
      SkuLookupResponseSchema,
    );
    if (
      product.lifecycle !== 'ACTIVE' ||
      localized.kind !== 'PRESENT' ||
      localized.name !== spec.name ||
      localized.description !== spec.description ||
      !product.variants.some((variant) => variant.variantId === variantId) ||
      !Predicate.isTagged(sku, 'found') ||
      sku.state !== 'CURRENT' ||
      sku.target.kind !== 'VARIANT' ||
      sku.target.variantId !== variantId
    ) {
      return yield* fail(`Catalog readback did not match ${spec.sku}.`);
    }
    return { productRef, variantRef };
  });
type Selection = Effect.Success<ReturnType<typeof seedProduct>>;

interface InventorySetupIdentity {
  readonly bindingId: string;
  readonly locationId: string;
  readonly positionId: string;
  readonly stockItemId: string;
  readonly unitId: string;
  readonly variantId: string;
}

export const verifiedLocalInventorySetup = (
  { items }: typeof CatalogVariantOnHandPageResponseSchema.Encoded,
  expected: InventorySetupIdentity,
) => {
  const [item] = items;
  if (
    items.length !== 1 ||
    item?.variantRef.resourceId !== expected.variantId ||
    (item.outcome !== 'ON_HAND_UNKNOWN' && item.outcome !== 'ON_HAND') ||
    item.stockItem.bindingRef.resourceId !== expected.bindingId ||
    item.stockItem.stockItemRef.resourceId !== expected.stockItemId ||
    item.stockItem.unitRef.resourceId !== expected.unitId ||
    item.stockItem.exactSelectionMeaning.kind !== 'PRODUCT_VARIANT' ||
    item.stockItem.exactSelectionMeaning.id !== `catalog-variant:${expected.variantId}` ||
    !item.positions.some(
      (position) =>
        position.positionRef.resourceId === expected.positionId &&
        position.stockLocation.ref.resourceId === expected.locationId,
    )
  ) {
    return null;
  }
  return item.outcome;
};

const seedPrice = (client: SeedClient, spec: (typeof localCommerceProducts)[number], catalogSelection: Selection) =>
  Effect.gen(function* establishPrice() {
    const audience = pricingAudience;
    const priceRef = ref('commerce.pricing', 'commerce.pricing.price', id(`price:${spec.sku}`));
    const unitBasis = { quantity: '1', unitRef };
    const exactIdentityKey: (typeof GrantExternalPriceSourceAuthorityPayloadSchema.Encoded)['exactIdentityKey'] = {
      catalogSelection,
      commercialScope: { channelId: 'B2C', marketId: market.resourceId, sellingLegalEntityId: akrosDemoLegalEntityId },
      currencyCode: 'CZK',
      priceGroupSelector: { kind: 'NO_GROUP' },
      unitBasis,
    };
    const authority = { sourceAuthorityRef: source, sourceAuthorityVersion: '1' };
    const mapping = { mappingContractRef: source, mappingContractVersion: '1' };
    yield* action(
      client,
      audience,
      'grant-external-price-source-authority',
      GrantExternalPriceSourceAuthorityPayloadSchema,
      {
        authority,
        effectivePeriod: { effectiveFrom },
        exactIdentityKey,
        mapping,
        reason,
        verificationRef: source,
      },
      GrantExternalPriceSourceAuthorityResultSchema,
    );
    const monetaryAmount = { amount: spec.netCzk, currencyCode: 'CZK' };
    const defined = yield* action(
      client,
      audience,
      'define-price',
      DefinePricePayloadSchema,
      {
        effectiveFrom,
        identityKey: exactIdentityKey,
        monetaryAmount,
        priceRef,
        reason,
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping,
          originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
          sourceAssertionId: id(`price-assertion:${spec.sku}`),
          sourceAuthority: authority,
          sourceRecord: {
            sourceChangeCorrelation: `${source}:${spec.sku}`,
            sourceRecordRef: spec.sku,
            sourceRecordVersion: '1',
            sourceSystem: { ownerModuleId: 'commerce.catalog', sourceSystemRef: source },
          },
          timing: {
            importedAt: effectiveFrom,
            ownerBusinessEffectiveAt: effectiveFrom,
            sourceEffectiveAt: effectiveFrom,
          },
        },
      },
      DefinePriceResultSchema,
    );
    if (defined.outcome !== 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
      return yield* fail(`Pricing refused ${spec.sku}: ${defined.outcome}.`);
    }
    const observed = yield* read(
      client,
      audience,
      'price-schedule',
      PriceScheduleRequestSchema,
      { priceRef },
      PriceScheduleResponseSchema,
    );
    if (
      observed.outcome !== 'PRICE_SCHEDULE_CURRENT' ||
      Number(observed.schedule.current?.definition.revision.monetaryAmount.amount) !== Number(spec.netCzk)
    ) {
      return yield* fail(`Current CZK price did not match ${spec.sku}.`);
    }
    return priceRef.resourceId;
  });

const seedStock = (
  client: SeedClient,
  spec: (typeof localCommerceProducts)[number],
  selection: Selection,
  stockLocationRef: string,
  ownerConfigurationId: string,
) =>
  Effect.gen(function* establishStock() {
    const exactSelectionMeaning = {
      id: `catalog-variant:${selection.variantRef.resourceId}`,
      kind: 'PRODUCT_VARIANT',
    } as const;
    const { stockItem } = yield* action(
      client,
      inventory,
      'register-stock-item',
      RegisterStockItemPayloadSchema,
      { exactSelectionMeaning, unitRef },
      RegisterStockItemResultSchema,
    );
    const bindingId = id(`binding:${spec.sku}`);
    yield* action(
      client,
      inventory,
      'establish-catalog-to-stock-binding',
      EstablishCatalogToStockBindingPayloadSchema,
      {
        bindingRef: ref(inventoryModule, 'commerce.inventory.catalog-to-stock-binding', bindingId),
        candidate: { catalogSelection: selection, exactSelectionMeaning, stockItem },
        evidence: { authority: 'INVENTORY_BINDING_OWNER', ownerEvidenceRef: `${source}:${spec.sku}` },
      },
      EstablishCatalogToStockBindingResultSchema,
    );
    const { stockPosition } = yield* action(
      client,
      inventory,
      'establish-stock-position',
      EstablishStockPositionPayloadSchema,
      {
        ownerConfigurationRef: { ...backend, resourceId: ownerConfigurationId },
        scope: {
          customerConfigurationId,
          stockItemRef: stockItem.stockItemRef,
          stockLocationRef: ref(inventoryModule, 'commerce.inventory.stock-location', stockLocationRef),
          unitRef,
        },
      },
      EstablishStockPositionResultSchema,
    );
    const page = yield* read(
      client,
      inventory,
      'catalog-variant-on-hand-page',
      CatalogVariantOnHandPageRequestSchema,
      { customerConfigurationId, variantRefs: [selection.variantRef] },
      CatalogVariantOnHandPageResponseSchema,
    );
    const expected = {
      bindingId,
      locationId: stockLocationRef,
      positionId: stockPosition.ref.resourceId,
      stockItemId: stockItem.stockItemRef.resourceId,
      unitId: unitRef.resourceId,
      variantId: selection.variantRef.resourceId,
    };
    const stockState = verifiedLocalInventorySetup(page, expected);
    if (
      stockState === null ||
      page.customerConfigurationId !== customerConfigurationId ||
      page.backend.kind !== 'ontos_wms' ||
      page.backend.backendId !== source
    ) {
      return yield* fail(
        `Inventory setup readback did not match ${spec.sku} (${page.items[0]?.outcome ?? 'NO_RESULT'}).`,
      );
    }
    return { ...expected, stockState };
  });

const seedAssortment = (client: SeedClient, spec: (typeof localCommerceProducts)[number], { productRef }: Selection) =>
  Effect.gen(function* establishAssortment() {
    const audience = 'assortment';
    const stableCode = `local-${spec.sku.toLowerCase()}`;
    const { initialRuleRevisionRef } = yield* action(
      client,
      audience,
      'create-rule',
      CreateRulePayloadSchema,
      {
        effect: 'ALLOW',
        provenanceRef: source,
        purpose: 'PURCHASE',
        reason,
        selector: { kind: 'PRODUCT', productRef },
        stableCode,
      },
      CreateRuleResultSchema,
    );
    const { applicabilityBindingRef } = yield* action(
      client,
      audience,
      'create-applicability-binding',
      CreateApplicabilityBindingPayloadSchema,
      {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: ref('commerce.channel', 'commerce.channel.channel', 'B2C'),
          commerceMarketRef: market,
          sellingLegalEntityRef: seller,
        },
        effectiveFrom,
        provenanceRef: source,
        reason,
        ruleRevisionRef: initialRuleRevisionRef,
      },
      CreateApplicabilityBindingResultSchema,
    );
    const revision = yield* read(
      client,
      audience,
      'configuration',
      ConfigurationRequestSchema,
      { resource: initialRuleRevisionRef.sourceRef },
      ConfigurationResponseSchema,
    );
    const binding = yield* read(
      client,
      audience,
      'configuration',
      ConfigurationRequestSchema,
      { resource: applicabilityBindingRef },
      ConfigurationResponseSchema,
    );
    if (
      revision.configuration.kind !== 'REVISION' ||
      revision.configuration.value.effect !== 'ALLOW' ||
      revision.configuration.value.selector.kind !== 'PRODUCT' ||
      revision.configuration.value.selector.productRef.resourceId !== productRef.resourceId ||
      binding.configuration.kind !== 'BINDING' ||
      binding.configuration.value.commercialScope.commerceMarketRef?.resourceId !== market.resourceId
    ) {
      return yield* fail(`Assortment readback did not match ${spec.sku}.`);
    }
    return applicabilityBindingRef.resourceId;
  });

const observeFixture = <A, E, R>(failures: string[], label: string, operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* observe() {
    const result = yield* Effect.result(operation);
    if (Result.isFailure(result)) {
      const error = result.failure;
      const message = Schema.is(DemoSeedError)(error) ? error.reason : String(error);
      failures.push(`${label}: ${message}`);
      return null;
    }
    yield* Console.log(`${label}: verified`, result.success);
    return result.success;
  });

const establishCurrencies = (client: SeedClient) =>
  Effect.gen(function* setupCurrencies() {
    return yield* action(
      client,
      pricingAudience,
      'set-supported-currencies',
      SetSupportedCurrenciesPayloadSchema,
      {
        expectedState: { state: 'ABSENT' },
        intendedEffectivePeriod: { effectiveFrom, effectiveTo: null },
        intent: 'ESTABLISH_CURRENT',
        reason,
        schemaVersion: '2',
        supportedCurrencies: ['CZK'],
      },
      SetSupportedCurrenciesResultSchema,
    );
  });

const establishInventory = (client: SeedClient) =>
  Effect.gen(function* setupInventory() {
    const configured = yield* action(
      client,
      inventory,
      'select-inventory-backend',
      SelectInventoryBackendPayloadSchema,
      {
        authorizationTargetRef: backend,
        customerConfigurationId,
        selection: {
          backend: 'ontos_wms',
          backendId: source,
          exactReservationCapability: 'SUPPORTED',
          stockCorrectionCapability: 'SUPPORTED',
        },
      },
      SelectInventoryBackendResultSchema,
    );
    if (configured.outcome === 'BACKEND_CONFIGURATION_CONFLICT') {
      return yield* fail('Inventory already has a different backend for the local fixture configuration.');
    }
    const { stockLocation } = yield* action(
      client,
      inventory,
      'create-stock-location',
      CreateStockLocationPayloadSchema,
      {
        addressEvidence: { countryCode: 'CZ', lines: ['Fiktivní sklad místního dema'] },
        displayName: 'Dílna – místní demo',
        operationalScope: { _tag: 'PHYSICAL_SITE', physicalSiteKeys: [source] },
      },
      CreateStockLocationResultSchema,
    );
    return { configuration: configured.configuration.configurationId, location: stockLocation.ref.resourceId };
  });

export const seedLocalCommerceCatalog = (client: SeedClient, checkpointDirectory: string) =>
  Effect.gen(function* seedCommerce() {
    yield* action(
      client,
      catalogAudience,
      'create-product-unit',
      CreateProductUnitPayloadSchema,
      {
        code: 'LOCAL-KS',
        evidenceRefs: [source],
        label: 'Kus (lokální demo)',
        reason,
        rule: { rounding: 'DOWN', step: '1' },
        unitRef,
      },
      CreateProductUnitResultSchema,
    );
    const catalogProducts = [];
    for (const spec of localCommerceProducts) {
      const selection = yield* seedProduct(client, spec);
      catalogProducts.push({ selection, spec });
      yield* Console.log({ ...selection, sku: spec.sku });
    }
    yield* Console.log(`Catalog readback: ${catalogProducts.length} active products with current SKUs.`);
    const failures: string[] = [];
    const marketReport = yield* observeFixture(failures, 'Market / Storefront', seedMarket(client));
    yield* observeFixture(failures, 'Payment terms', seedPaymentTerm(client));
    yield* observeFixture(failures, 'Price Group', seedPriceGroup(client, checkpointDirectory));
    if (marketReport === null) {
      failures.push('Pricing and Assortment skipped: local Market was not verified.');
    } else {
      const currencies = yield* observeFixture(failures, 'Pricing currencies', establishCurrencies(client));
      for (const { selection, spec } of catalogProducts) {
        if (currencies !== null) {
          yield* observeFixture(
            failures,
            `Pricing ${spec.sku} (${spec.netCzk} CZK net)`,
            seedPrice(client, spec, selection),
          );
        }
        yield* observeFixture(failures, `Assortment ${spec.sku}`, seedAssortment(client, spec, selection));
      }
    }
    const stock = yield* observeFixture(failures, 'Inventory setup', establishInventory(client));
    if (stock !== null) {
      for (const { selection, spec } of catalogProducts) {
        yield* observeFixture(
          failures,
          `Inventory ${spec.sku}`,
          seedStock(client, spec, selection, stock.location, stock.configuration),
        );
      }
    }
    yield* Console.log(
      'Physical stock not seeded: the selected Inventory backend effect adapter is unavailable (#806). No receipts were enqueued.',
    );
    return failures;
  });

const tenantOperations = new Set([
  '/assortment/actions/create-rule',
  '/inventory/actions/create-stock-location',
  '/inventory/actions/establish-catalog-to-stock-binding',
  '/inventory/actions/establish-stock-position',
  '/inventory/actions/register-stock-item',
  '/inventory/actions/select-inventory-backend',
  '/price-group-catalog/actions/create-price-group',
  '/pricing/actions/set-supported-currencies',
  '/storefront-registry/actions/register-storefront-application',
]);

export const scopeLocalCatalogClient = (
  company: SeedClient,
  tenant: Effect.Success<ReturnType<typeof openCommerceSession>>['tenantCall'],
  compositionUrl: URL,
): SeedClient => ({
  ...company,
  call: (audience, route, input, payload, output, write, references) => {
    const tenantScoped =
      tenantOperations.has(route) ||
      (audience === 'price-group-catalog' && route === '/reads/price-group-catalog-head') ||
      (audience === catalogAudience && route !== '/reads/sku-lookup');
    if (!tenantScoped) {
      return company.call(audience, route, input, payload, output, write, references);
    }
    return Effect.gen(function* callTenant() {
      const key =
        write === true
          ? yield* localCommerceActionKey(
              audience,
              route,
              yield* Schema.encodeEffect(Schema.fromJsonString(input))(payload),
            )
          : undefined;
      return yield* tenant(audience, route, input, payload, output, compositionUrl, key);
    });
  },
});

const program = Effect.gen(function* runLocalCommerce() {
  const environment = resetChildEnvironment(yield* resetEnvironment);
  const { composition, shellOrigin } = yield* validateLocalFixtureTarget(environment);
  const email = localCommerceOperator;
  const password = yield* Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
    Config.withDefault(Redacted.make('password1234')),
  );
  const client = yield* Effect.acquireRelease(
    connectSeedClient(
      { legalEntityId: akrosDemoLegalEntityId, shellUrl: shellOrigin, tenantId: demoTenantId },
      email,
      password,
      localCommerceActionKey,
    ),
    (session) => session.signOut.pipe(Effect.ignore),
  );
  const tenantSession = yield* openCommerceSession(shellOrigin, password, email);
  const scopedClient = scopeLocalCatalogClient(client, tenantSession.tenantCall, composition);
  const failures = yield* seedLocalCommerceCatalog(
    scopedClient,
    path.join('.scratch', source, environment.ONTOS_DEMO_DATABASE_NAME, new URL(shellOrigin).host),
  );
  yield* observeFixture(
    failures,
    'Tax',
    Effect.gen(function* seedAkrosTax() {
      const tenant = yield* connectHttpTenant(shellOrigin, TenantIdSchema.make(demoTenantId), email, password);
      const company = tenant.companies.find(({ legalEntityId }) => legalEntityId === akrosDemoLegalEntityId);
      if (company === undefined) {
        return yield* fail('Local fixture owner cannot select the existing Akros company.');
      }
      const akros = { ...tenant, companies: [company] };
      const taxPlan = yield* runTaxBaseline('dry-run', akros, Option.none());
      const tax = yield* runTaxBaseline('apply', akros, Option.some(taxPlan.fingerprint), { companiesExpected: 1 });
      return tax.reports;
    }),
  );
  if (failures.length > 0) {
    return yield* fail(`Local commerce fixture failures:\n${failures.join('\n')}`);
  }
  return yield* Console.log(
    'All writable local commerce fixture owners verified. Availability is derived and is not seeded.',
  );
});

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.scoped,
      Effect.tapError((error) =>
        Console.error('reason' in error ? error.reason : `Local commerce fixtures stopped (${error._tag}).`),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
