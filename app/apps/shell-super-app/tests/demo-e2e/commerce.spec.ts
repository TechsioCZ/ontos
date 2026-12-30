import { expect } from 'e2e';
import { Effect } from 'effect';

import { OpenSelectionPopulationResponseSchema } from '../../../../packages/commerce-cart-contracts/src/apis/open-selection-population.ts';
import { PreapprovalCartObservationResponseSchema } from '../../../../packages/commerce-cart-contracts/src/apis/preapproval-cart-observation.ts';
import { ProductDetailResponseSchema } from '@app/catalog-selection-contracts/product-detail';
import { SkuLookupResponseSchema } from '../../../../verticals/catalog/shared/apis/sku-lookup.ts';
import { VariantHistoryResponseSchema } from '../../../../verticals/catalog/shared/apis/variant-history.ts';
import { CurrentMarketCatalogResponseSchema } from '../../../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import { PriceScheduleResponseSchema } from '../../../../verticals/pricing/shared/apis/price-schedule.ts';
import { StorefrontApplicationsResponseSchema } from '../../../../verticals/storefront-registry/shared/apis/storefront-applications.ts';
import { akrosDemoLegalEntityId, demoId, demoTenantId } from '../../../../scripts/demo/fixture-ids.mts';

import { test } from '../support/shell-page.ts';
import { demoRuntime } from '../support/demo/demo-runtime.ts';
import { operatorTest } from '../support/demo/operator-api.ts';

const products = [
  ['LOCAL-JASAN-400', 'Jasanová nástěnná police 40 cm', 690],
  ['LOCAL-LEN-30', 'Lněný úložný košík 30 cm', 320],
  ['LOCAL-HRNEK-350', 'Kameninový hrnek 350 ml – šalvěj', 215],
  ['LOCAL-HACEK-3', 'Nástěnné háčky – sada 3 ks', 285],
  ['LOCAL-BUK-320', 'Bukové servírovací prkénko 32 cm', 365],
  ['LOCAL-KVETINAC-140', 'Květináč s miskou 14 cm – terakota', 245],
] satisfies readonly (readonly [string, string, number])[];
const namespace = 'local-commerce-catalog-v1';
const variantId = (sku: string) => demoId(namespace, `variant:${sku}`);
const marketId = demoId(namespace, 'market-cz');
const storefrontAppId = 'local-dilna-storefront';
const unitId = demoId(namespace, 'unit-piece');
const ref = (moduleId: string, type: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${type}`,
  tenantId: demoTenantId,
});
operatorTest('native Catalog and Pricing agree on all six current Czech products', (operator) =>
  Effect.promise(async () => {
    const tenant = await demoRuntime.runPromise(operator.scope('tenant'));
    const productRefs = new Map<string, string>();
    await Promise.all(
      products.map(async ([sku, name]) => {
        await test.step(sku, async () => {
          const expectedVariant = ref('commerce.catalog', 'variant', variantId(sku));
          const history = await tenant(
            'catalog',
            'variant-history',
            {
              reference: { resourceRef: expectedVariant, revision: 1 },
            },
            VariantHistoryResponseSchema,
          );
          const product = await tenant(
            'catalog',
            'product-detail',
            {
              locale: 'cs',
              productRef: ref('commerce.catalog', 'product', history.productId),
            },
            ProductDetailResponseSchema,
          );
          expect(product.localized).toMatchObject({ kind: 'PRESENT', locale: 'cs', name });
          expect(product.product).toMatchObject({
            catalogReady: true,
            lifecycle: 'ACTIVE',
            variants: [{ lifecycle: 'ACTIVE', variantRef: expectedVariant }],
          });
          productRefs.set(sku, product.product.productRef.resourceId);
        });
      }),
    );
    expect(new Set(productRefs.values()).size).toBe(products.length);
    const company = await demoRuntime.runPromise(operator.scope('company'));
    await Promise.all(
      products.map(async ([sku, , netCzk]) => {
        await test.step(`${sku}: current SKU and unit price`, async () => {
          const lookup = await company('catalog', 'sku-lookup', { code: sku }, SkuLookupResponseSchema);
          expect(lookup).toMatchObject({
            _tag: 'found',
            displayCode: sku,
            state: 'CURRENT',
            target: { kind: 'VARIANT', tenantId: demoTenantId, variantId: variantId(sku) },
          });
          const price = await company(
            'pricing',
            'price-schedule',
            {
              priceRef: ref('commerce.pricing', 'price', demoId(namespace, `price:${sku}`)),
            },
            PriceScheduleResponseSchema,
          );
          expect(price.outcome).toBe('PRICE_SCHEDULE_CURRENT');
          if (price.outcome !== 'PRICE_SCHEDULE_CURRENT') {
            throw new Error(`${sku} has no current price schedule`);
          }
          const definition = price.schedule.current?.definition;
          expect(definition).toMatchObject({
            identityKey: {
              catalogSelection: {
                productRef: { resourceId: productRefs.get(sku) },
                variantRef: { resourceId: variantId(sku) },
              },
              commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId: akrosDemoLegalEntityId },
              priceGroupSelector: { kind: 'NO_GROUP' },
              unitBasis: { unitRef: { resourceId: unitId } },
            },
            revision: { monetaryAmount: { currencyCode: 'CZK' }, monetaryBoundary: 'PRE_TAX' },
          });
          expect(Number(definition?.identityKey.unitBasis.quantity)).toBe(1);
          expect(Number(definition?.revision.monetaryAmount.amount)).toBe(netCzk);
        });
      }),
    );
  }),
);

operatorTest('active Czech B2C market points to the registered demo storefront', (operator) =>
  Effect.promise(async () => {
    const company = await demoRuntime.runPromise(operator.scope('company'));
    const at = '2026-10-01T00:00:00.000Z';
    const registry = await company(
      'storefront-registry',
      'storefront-applications',
      { at },
      StorefrontApplicationsResponseSchema,
    );
    expect(registry.applications.find((app) => app.storefrontAppId === storefrontAppId)).toMatchObject({
      allowedChannels: ['B2C'],
      lifecycle: 'ACTIVE',
    });
    const catalog = await company(
      'commerce-market-catalog',
      'current-market-catalog',
      { at },
      CurrentMarketCatalogResponseSchema,
    );
    expect(catalog.markets.find((market) => market.marketRef.resourceId === marketId)).toMatchObject({
      channels: ['B2C'],
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'LOCAL-DILNA-CZ',
      supportedLocales: ['cs'],
    });
    expect(
      catalog.associations.find((association) => association.storefrontRef.appId === storefrontAppId),
    ).toMatchObject({
      channel: 'B2C',
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: akrosDemoLegalEntityId },
    });
  }),
);

operatorTest('seeded commerce draft contains one unit of each Catalog selection before buyer approval', (operator) =>
  Effect.promise(async () => {
    const tenant = await demoRuntime.runPromise(operator.scope('tenant'));
    const population = await tenant(
      'commerce-cart',
      'open-selection-population',
      { tenantId: demoTenantId },
      OpenSelectionPopulationResponseSchema,
    );
    const expectedVariants = products.map(([sku]) => variantId(sku)).toSorted();
    const drafts = new Map<string, (typeof population.entries)[number][]>();
    for (const entry of population.entries) {
      if (entry.legalEntityId !== akrosDemoLegalEntityId) {
        continue;
      }
      const entries = drafts.get(entry.cartRef.resourceId) ?? [];
      entries.push(entry);
      drafts.set(entry.cartRef.resourceId, entries);
    }
    const matchingDraft = [...drafts.values()].find((entries) => {
      const variants = entries.map((entry) => entry.selection.variantRef?.resourceId).toSorted();
      return variants.length === expectedVariants.length && variants.every((id, i) => id === expectedVariants[i]);
    });
    const [head] = matchingDraft ?? [];
    if (head === undefined) {
      throw new Error('No open Šroubárna draft with all six seeded Catalog variants');
    }
    const company = await demoRuntime.runPromise(operator.scope('company'));
    const { cart } = await company(
      'commerce-cart',
      'preapproval-cart-observation',
      {
        cartRef: head.cartRef,
        revision: head.cartRevisionRef.revision,
      },
      PreapprovalCartObservationResponseSchema,
    );
    expect(cart.status).toBe('OPEN');
    expect(cart.legalEntityId).toBe(akrosDemoLegalEntityId);
    expect(cart.entries.map((entry) => entry.selection.variantRef?.resourceId).toSorted()).toEqual(expectedVariants);
    for (const entry of cart.entries) {
      expect(entry.quantity).toMatchObject({ amount: '1', unitRef: { resourceId: unitId } });
    }
  }),
);
