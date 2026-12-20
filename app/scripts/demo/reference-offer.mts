import { isDeepStrictEqual } from 'node:util';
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
} from '@app/catalog-selection-contracts/product-detail';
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
import { DateTime, Effect, Predicate, Schema } from 'effect';
import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesResponseSchema,
} from '../../packages/pricing-contracts/src/apis/current-supported-currencies.ts';
import { demoId } from './fixture-ids.mts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

type Client = Pick<SeedClient, 'call'>;
const source = 'ontos-demo-reference-v1';
const reason = 'DEV OntOS Demo reference shop';
const spec = {
  description: 'Modrý keramický hrnek na kávu.',
  name: 'Keramický hrnek Modřín',
  netCzk: '100',
  sku: 'ONTOS-REFERENCE-01',
};
const demoTenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const catalogModule = 'commerce.catalog';
const catalogAudience = 'catalog';
const pricingAudience = 'pricing';
const effectiveFrom = '2026-10-01T00:00:00.000Z';
const id = (key: string) => demoId(source, key);
const fail = (message: string) => new DemoSeedError({ reason: message });
const ref = <const M extends string, const T extends string>(moduleId: M, resourceType: T, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: demoTenantId,
});
const unitRef = ref(catalogModule, 'commerce.catalog.product-unit', id('unit-piece'));
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const read = <P extends Schema.Top, R extends Schema.Top>(
  client: Client,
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
  client: Client,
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

const seedProduct = (client: Client) =>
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
    if (productRef.tenantId !== demoTenantId || variantId !== id(`variant:${spec.sku}`)) {
      return yield* fail('Unexpected DEV Catalog identity');
    }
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
      !isDeepStrictEqual(product.productRef, productRef) ||
      !product.catalogReady ||
      product.lifecycle !== 'ACTIVE' ||
      localized.kind !== 'PRESENT' ||
      localized.locale !== 'cs' ||
      localized.name !== spec.name ||
      localized.description !== spec.description ||
      !product.variants.some((variant) => variant.variantId === variantId && variant.lifecycle === 'ACTIVE') ||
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
const seedPrice = (client: Client, catalogSelection: Selection, marketId: string, legalEntityId: string) =>
  Effect.gen(function* establishPrice() {
    const audience = pricingAudience;
    const priceRef = ref('commerce.pricing', 'commerce.pricing.price', id(`price:${spec.sku}`));
    const unitBasis = { quantity: '1', unitRef };
    const exactIdentityKey: (typeof GrantExternalPriceSourceAuthorityPayloadSchema.Encoded)['exactIdentityKey'] = {
      catalogSelection,
      commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId: legalEntityId },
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
      !isDeepStrictEqual(observed.schedule.current?.definition.identityKey, exactIdentityKey) ||
      !isDeepStrictEqual(observed.schedule.current?.definition.priceRef, priceRef) ||
      observed.schedule.current?.definition.revision.monetaryAmount.currencyCode !== 'CZK' ||
      Number(observed.schedule.current?.definition.revision.monetaryAmount.amount) !== Number(spec.netCzk)
    ) {
      return yield* fail(`Current CZK price did not match ${spec.sku}.`);
    }
    return priceRef.resourceId;
  });

export const seedReferenceOffer = (client: Client, marketId: string, legalEntityId: string) =>
  Effect.gen(function* offer() {
    yield* action(
      client,
      catalogAudience,
      'create-product-unit',
      CreateProductUnitPayloadSchema,
      {
        code: 'REF-KS',
        evidenceRefs: [source],
        label: 'Kus (referenční obchod)',
        reason,
        rule: { rounding: 'DOWN', step: '1' },
        unitRef,
      },
      CreateProductUnitResultSchema,
    );
    const selection = yield* seedProduct(client);
    const current = yield* read(
      client,
      pricingAudience,
      'current-supported-currencies',
      CurrentSupportedCurrenciesRequestSchema,
      { effectiveAt: yield* now, tenantId: demoTenantId },
      CurrentSupportedCurrenciesResponseSchema,
    );
    if (
      current.outcome === 'SUPPORTED_CURRENCIES_UNAVAILABLE' &&
      current.code === 'pricing_currency_support_not_initialized'
    ) {
      yield* action(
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
    } else if (!('supportedCurrencies' in current) || !current.supportedCurrencies.includes('CZK')) {
      return yield* fail('Existing Pricing currencies do not include CZK');
    }
    yield* seedPrice(client, selection, marketId, legalEntityId);
    return { ...selection, query: spec.name, unitRef };
  });
