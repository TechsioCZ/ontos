// @rstest-environment happy-dom
// The actual staff clients reach only the published read endpoints over the in-process network.
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { ProductPageApi, ProductPageRequestSchema } from '@app/catalog/api/product-page';
import { ProductRecordSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  PriceGroupSourceAssociationsApi,
  PriceGroupSourceAssociationsForbiddenProblemSchema,
  PriceGroupSourceAssociationsRequestSchema,
  PriceGroupSourceAssociationsResponseSchema,
} from '@app/price-group-catalog/apis/price-group-source-associations';
import { pricingApi } from '@app/pricing/api';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePrice, CatalogPagePricesRequest } from '@app/pricing-contracts/catalog-page-prices';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { Effect, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, expect, it } from 'effect-rstest';
import { RecordsApi, RecordsRequestSchema } from '../../shared/apis/records.ts';
import { mountInRoute } from '../support/module-ui.ts';
import { PriceLists } from '../../src/routes/[lang]/provoz/produkty/price-lists.tsx';
import { priceListVariants } from '../../src/routes/[lang]/provoz/produkty/price-list-reads.ts';

const bases = {
  catalog: '/catalog-api',
  merchandise: '/merchandise-api',
  'price-group-catalog': '/price-group-catalog-api',
  pricing: '/pricing-api',
  'symmy-integration': '/symmy-integration-api',
} as const;
const records = RecordsApi.groups.records.endpoints.execute.prefix(bases.merchandise);
const lists = PriceGroupSourceAssociationsApi.groups.priceGroupSourceAssociations.endpoints.execute.prefix(
  bases['price-group-catalog'],
);
const source = symmyIntegrationApi.groups.symmyCompanyStockSource.endpoints.execute.prefix(bases['symmy-integration']);
const catalog = ProductPageApi.groups.productPage.endpoints.execute.prefix(bases.catalog);
const prices = pricingApi.prefix(bases.pricing).groups;
const scopes = prices.externalPriceSourceScopes.endpoints.execute;
const pricing = prices.catalogPagePrices.endpoints.execute;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const instant = '2026-10-15T10:00:00.000Z';
const productInput = {
  active: true,
  catalogProductId: id(2),
  catalogVariantId: id(3),
  category: 'Šrouby',
  createdAt: instant,
  currentPriceMinor: 9900,
  id: 'product-1',
  importedVia: 'symmy',
  lowStock: false,
  lowStockThreshold: 0,
  name: 'Šroub',
  priceHistory: [],
  sku: 'SKU-M6',
  stockOnHand: 0,
  stockValueMinor: 0,
  unit: 'ks',
  updatedAt: instant,
} as const;
const product = Schema.decodeSync(ProductRecordSchema)(productInput);
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(9),
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(3),
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(4),
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
} as const;
const item = { catalogSelection: { productRef, variantRef }, unitBasis: { quantity: '1', unitRef } } as const;
const scope = { channelId: 'B2C', currencyCode: 'CZK', marketId: 'cz', unitId: unitRef.resourceId, unitQuantity: '1' };
const route = { issuer: 'symmy-akros', namespace: 'akros-erp', routeId: '9e355544-4242-4704-a9d3-0ef0832fc328' };
const groupRef = (n: number) =>
  ({
    moduleId: 'pricing.price-group-catalog',
    resourceId: id(n),
    resourceType: 'pricing.price-group-catalog.price-group',
    tenantId,
  }) as const;
const fingerprint = 'a'.repeat(64);
const association = (n: number) =>
  ({
    group: {
      businessCode: `VELKO_${n}`,
      catalogRevision: 1,
      definition: {
        acceptedCatalogRevision: 1,
        classificationPurpose: 'test',
        compatibilityContracts: [{ contractId: 'test', version: 1 }],
        created: { actionInvocationId: id(59), actorPrincipalId: id(60), reason: 'test', trustedAt: instant },
        definitionRevisionId: id(52),
        description: 'test',
        displayName: `Velkoobchod ${n}`,
        effectivePeriod: { effectiveFrom: instant, effectiveTo: null },
        meaningFingerprint: fingerprint,
        previousDefinitionRevisionId: null,
        priceGroupRef: groupRef(n),
        revisionNumber: 1,
        semanticContinuity: null,
      },
      lifecycle: {
        activeFrom: n === 15 ? '2099-01-01T00:00:00.000Z' : instant,
        retiredAt: n === 14 ? instant : null,
        state: n === 14 ? 'RETIRED' : 'ACTIVE',
      },
      meaningFingerprint: fingerprint,
    },
    priceGroupRef: groupRef(n),
    sourceCorrelation: { ...route, mappingVersion: 'v1', recordKey: `00${n}` },
  }) as const;
const forbidden = PriceGroupSourceAssociationsForbiddenProblemSchema.make({
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:forbidden',
});
const localized = { kind: 'MISSING_TRANSLATION', requestedLocale: 'cs' };
const found = (amount: string, group?: number): CatalogPagePrice => ({
  ...item,
  _tag: 'PRICE_FOUND',
  channelId: 'B2C',
  priceGroupSelector:
    group === undefined ? { kind: 'NO_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef: groupRef(group) },
  priceRef: { moduleId: 'commerce.pricing', resourceId: id(5), resourceType: 'commerce.pricing.price', tenantId },
  priceRevision: {
    effectiveFrom: instant,
    monetaryAmount: { amount, currencyCode: 'CZK' },
    monetaryBoundary: 'PRE_TAX',
    revision: 4,
    revisionId: id(6),
  },
  quantityTiers:
    group === undefined
      ? {
          _tag: 'QUANTITY_TIERS_CURRENT',
          tiers: [
            {
              monetaryBoundary: 'PRE_TAX',
              thresholdQuantity: '100',
              unitPrice: { amount: '0.20', currencyCode: 'CZK' },
            },
          ],
        }
      : { _tag: 'QUANTITY_TIERS_UNAVAILABLE', retryable: true },
});
const exactPrice = ({ priceGroupRef }: CatalogPagePricesRequest): CatalogPagePrice => {
  switch (priceGroupRef?.resourceId) {
    case id(10): {
      return found('15.012345678', 10);
    }
    case id(11): {
      return found('0', 11);
    }
    case id(12): {
      return { ...item, _tag: 'NO_APPLICABLE_PRICE', retryable: false };
    }
    case id(13): {
      // Wrong selector: must not substitute a base price.
      return found('999');
    }
    case undefined: {
      return found('20');
    }
    default: {
      throw new Error('Unexpected price group');
    }
  }
};
const owners = () => {
  const state = {
    configuration: 'akros',
    count: 6,
    denied: false,
    foreign: false,
    multipleScopes: false,
    wrongVariant: false,
  };
  const listRequests: (typeof PriceGroupSourceAssociationsRequestSchema.Type)[] = [];
  const selections: (typeof ProductPageRequestSchema.Type)[] = [];
  const priceRequests: CatalogPagePricesRequest[] = [];
  const views: (typeof RecordsRequestSchema.Type)['view'][] = [];
  const network = browserNetwork(
    shellGatewayIssuer(bases).application,
    HttpRouter.add(records.method, records.path, () =>
      Effect.gen(function* products() {
        const { view } = yield* HttpServerRequest.schemaBodyJson(RecordsRequestSchema).pipe(Effect.orDie);
        views.push(view);
        return HttpServerResponse.jsonUnsafe({
          actorPrincipalRef: { principalId: id(27), tenantId },
          canWrite: false,
          movements: [],
          orders: [],
          products: [product],
          revision: 1,
        });
      }),
    ),
    HttpRouter.add(source.method, source.path, () =>
      Effect.succeed(HttpServerResponse.jsonUnsafe({ customerConfigurationIds: [state.configuration] })),
    ),
    HttpRouter.add(lists.method, lists.path, () =>
      Effect.gen(function* list() {
        const payload = yield* HttpServerRequest.schemaBodyJson(PriceGroupSourceAssociationsRequestSchema).pipe(
          Effect.orDie,
        );
        listRequests.push(payload);
        if (state.denied) {
          return HttpServerResponse.jsonUnsafe(forbidden, { status: 403 });
        }
        const { limit, offset } = payload;
        const associations = Array.from({ length: Math.min(limit, state.count - offset) }, (_, index) =>
          association(10 + offset + index),
        );
        const page = Schema.decodeSync(PriceGroupSourceAssociationsResponseSchema)({
          associations,
          count: state.count,
          limit,
          offset,
        });
        return HttpServerResponse.jsonUnsafe(page);
      }),
    ),
    HttpRouter.add(scopes.method, scopes.path, () =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({
          scopes: state.multipleScopes ? [scope, { ...scope, channelId: 'B2B' }] : [scope],
        }),
      ),
    ),
    HttpRouter.add(catalog.method, catalog.path, () =>
      Effect.gen(function* lookup() {
        const request = yield* HttpServerRequest.schemaBodyJson(ProductPageRequestSchema).pipe(Effect.orDie);
        selections.push(request);
        const tenant = state.foreign ? id(42) : tenantId;
        const variant = {
          ...variantRef,
          resourceId: state.wrongVariant ? id(33) : variantRef.resourceId,
          tenantId: tenant,
        };
        return HttpServerResponse.jsonUnsafe({
          count: 1,
          items: [
            {
              categories: [],
              lifecycle: 'ACTIVE',
              localized,
              media: [],
              productRef: { ...productRef, tenantId: tenant },
              revision: 1,
              variants: [{ lifecycle: 'ACTIVE', localized, options: [], variantRef: variant }],
            },
          ],
        });
      }),
    ),
    HttpRouter.add(pricing.method, pricing.path, () =>
      Effect.gen(function* price() {
        const request = yield* HttpServerRequest.schemaBodyJson(CatalogPagePricesRequestSchema).pipe(Effect.orDie);
        priceRequests.push(request);
        return HttpServerResponse.jsonUnsafe({
          _tag: 'CATALOG_PAGE_PRICED',
          effectiveAt: instant,
          prices: [exactPrice(request)],
        });
      }),
    ),
  );
  return { listRequests, network, priceRequests, selections, state, views };
};
const tableRows = () =>
  [...document.querySelectorAll('tbody tr')].map((row) => row.textContent?.replaceAll(/\s/gu, ' '));
const click = (name: string) => acted(() => buttons(name)[0]?.click());
const loaded = (label: string) => waitUntil(() => text().includes(label)).pipe(Effect.andThen(networkIdle));
afterEach(unmountAll);

it.live(
  'shows the saved list codes and exact net amounts, including zero, without a customer or a group fallback',
  () => {
    const { listRequests, network, priceRequests, selections, state } = owners();
    return Effect.gen(function* comparison() {
      yield* pinTestDocument;
      yield* mountInRoute(<PriceLists product={product} />, { url: '/cs/test' });
      yield* loaded('Cena není nastavena');
      expect(text()).toContain('Pouze ke čtení');
      expect(text()).toContain('SKU-M6');
      expect(text()).toContain('Cena bez DPH');
      expect(buttons('Uložit')).toHaveLength(0);
      expect(tableRows()).toEqual([
        expect.stringContaining('20,00 Kč'),
        expect.stringContaining('VELKO_10001015,012345678 Kč'),
        expect.stringContaining('00110,00 Kč'),
        expect.stringContaining('0012—Cena není nastavena'),
        expect.stringContaining('0013—Cenu nebo ceník nelze ověřit'),
        expect.stringContaining('Platnost skončila'),
        expect.stringContaining('Zatím neplatí'),
        expect.stringContaining('100 ks0,20 Kč'),
      ]);
      expect(text()).not.toContain('999');
      expect(listRequests).toEqual([{ ...route, limit: 10, offset: 0 }]);
      expect(selections).toEqual([
        { lifecycles: ['ACTIVE', 'DRAFT'], limit: 1, locale: 'cs', offset: 0, variantId: id(3) },
      ]);
      const base = { channelId: 'B2C', currencyCode: 'CZK', items: [item], marketId: 'cz' };
      expect(priceRequests).toHaveLength(5);
      expect(priceRequests[0]).toEqual(base);
      expect(priceRequests.slice(1)).toEqual(
        expect.arrayContaining([10, 11, 12, 13].map((n) => ({ ...base, priceGroupRef: groupRef(n) }))),
      );
      state.denied = true;
      yield* click('Obnovit ceníky');
      yield* loaded('K ceníkům nemáte přístup');
      expect(tableRows()).toHaveLength(0);
      expect(text()).not.toContain('Velkoobchod');
      expect(priceRequests).toHaveLength(5);
    }).pipe(Effect.provide(network));
  },
);

it.live('browses only the requested pages without selecting a product or requesting any price', () => {
  const { listRequests, network, priceRequests, selections, state } = owners();
  state.count = 11;
  return Effect.gen(function* browse() {
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { url: '/cs/test' });
    yield* loaded('Velkoobchod 19');
    expect(tableRows()).toHaveLength(10);
    yield* click('Další ceníky');
    yield* loaded('Velkoobchod 20');
    expect(tableRows()).toHaveLength(1);
    expect(text()).not.toContain('Velkoobchod 19');
    yield* click('Předchozí ceníky');
    yield* loaded('Velkoobchod 10');
    expect(listRequests.map(({ offset }) => offset)).toEqual([0, 10, 0]);
    expect(selections).toHaveLength(0);
    expect(priceRequests).toHaveLength(0);
  }).pipe(Effect.provide(network));
});

it.live('never guesses another company, variant, tenant or pricing scope', () => {
  const { listRequests, network, priceRequests, state } = owners();
  state.configuration = 'other';
  return Effect.gen(function* boundaries() {
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists product={product} />, { url: '/cs/test' });
    yield* loaded('nelze určit zdroj ceníků');
    expect(listRequests).toHaveLength(0);
    state.configuration = 'akros';
    state.wrongVariant = true;
    yield* click('Obnovit ceníky');
    yield* loaded('nelze jednoznačně propojit');
    state.wrongVariant = false;
    state.foreign = true;
    yield* click('Obnovit ceníky');
    yield* loaded('Cenu nebo ceník nelze ověřit');
    state.foreign = false;
    state.multipleScopes = true;
    yield* click('Obnovit ceníky');
    yield* loaded('nelze jednoznačně určit trh');
    expect(priceRequests).toHaveLength(0);
  }).pipe(Effect.provide(network));
});

it('matches grouped variants by saved identity, not display order, duplicate SKU or the parent default', () => {
  const variant = { active: true, attributes: '', name: 'M6', priceMinor: 25, sku: 'SAME' };
  const record = { ...variant, availability: 'IN_STOCK', priceHistory: [], stockOnHand: 1 } as const;
  const grouped = Schema.decodeSync(ProductRecordSchema)({
    ...productInput,
    variantRecords: [
      { ...record, id: 'large' },
      { ...record, id: 'small', sourceUnit: 'bal' },
    ],
    variants: [
      { ...variant, catalogVariantId: id(7), id: 'small' },
      { ...variant, id: 'large' },
    ],
  });
  expect(priceListVariants(grouped).map((row) => [row.id, row.catalogVariantId, row.unit])).toEqual([
    ['large', undefined, 'ks'],
    ['small', id(7), 'bal'],
  ]);
  expect(
    priceListVariants({
      ...grouped,
      variantRecords: [...(grouped.variantRecords ?? []), ...(grouped.variantRecords ?? [])],
    }),
  ).toEqual([]);
});

const withoutBase = {
  attributes: '',
  catalogVariantId: id(3),
  id: 'unpriced',
  name: 'M8',
  sku: 'SKU-M8',
  unit: 'ks',
} as const;
const withBase = {
  attributes: '',
  catalogVariantId: id(7),
  id: 'priced',
  name: 'M6',
  priceMinor: 25,
  sku: 'SKU-M6',
} as const;

it('never substitutes the parent when none of the linked variants has a local price', () => {
  const unpriced = Schema.decodeSync(ProductRecordSchema)({
    ...productInput,
    catalogVariantId: id(42),
    variants: [withoutBase],
  });
  expect(priceListVariants(unpriced)).toEqual([
    { catalogVariantId: id(3), id: 'unpriced', name: 'M8', sku: 'SKU-M8', unit: 'ks' },
  ]);
});

const optionFor = (sku: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((candidate) =>
    candidate.textContent?.includes(sku),
  );

const pick = (sku: string) =>
  Effect.gen(function* pickSku() {
    const input = Option.getOrThrow(
      Option.fromNullishOr(document.querySelector<HTMLInputElement>('input[role="combobox"]')),
    );
    yield* acted(() => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });
    yield* waitUntil(() => optionFor(sku) !== undefined, 1200);
    yield* acted(() => optionFor(sku)?.click());
  });

it.live('searches only imported products, loads the saved selection without orders, and clears the comparison', () => {
  const { network, priceRequests, views } = owners();
  return Effect.gen(function* search() {
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { url: '/cs/test' });
    yield* loaded('Velkoobchod 10');
    yield* pick('SKU-M6');
    yield* loaded('Cena není nastavena');
    expect(views).toEqual([
      { importedVia: 'symmy', limit: 20, ordersLimit: 0, summary: true, totals: [] },
      { limit: 1, ordersLimit: 0, productIds: [product.id], totals: [] },
    ]);
    yield* click('Zobrazit jen ceníky');
    yield* loaded('Velkoobchod 10');
    expect(text()).not.toContain('Cena bez DPH');
    expect(priceRequests).toHaveLength(5);
  }).pipe(Effect.provide(network));
});

it.live('requires an explicit choice and can compare a grouped SKU even before it has a local price', () => {
  const { network, priceRequests, selections } = owners();
  const grouped = Schema.decodeSync(ProductRecordSchema)({
    ...productInput,
    variantRecords: [{ ...withBase, active: true, availability: 'IN_STOCK', priceHistory: [], stockOnHand: 1 }],
    variants: [withBase, withoutBase],
  });
  return Effect.gen(function* choose() {
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists product={grouped} />, { url: '/cs/test' });
    yield* loaded('Velkoobchod 10');
    expect(selections).toHaveLength(0);
    yield* pick('SKU-M8');
    yield* loaded('Cena není nastavena');
    expect(text()).toContain('SKU-M8');
    expect(selections.map(({ variantId }) => variantId)).toEqual([id(3)]);
    expect(priceRequests).toHaveLength(5);
  }).pipe(Effect.provide(network));
});
