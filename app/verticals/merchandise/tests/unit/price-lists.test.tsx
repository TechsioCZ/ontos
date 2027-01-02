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
import { Deferred, Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { RecordsApi, RecordsForbiddenProblemSchema, RecordsRequestSchema } from '../../shared/apis/records.ts';
import type { PriceListTargetSchema } from '../../shared/apis/records.ts';
import { mountInRoute } from '../support/module-ui.ts';
import { RecordsPage, preloadPage } from '../../src/routes/[lang]/provoz/produkty/page.tsx';
import { PriceLists } from '../../src/routes/[lang]/provoz/produkty/price-lists.tsx';
import { priceListVariants } from '../../src/routes/[lang]/provoz/produkty/price-list-reads.ts';
import ProductDetailRoute, {
  ProductDetailPageRouteParams,
} from '../../src/routes/[lang]/provoz/produkty/[id]/page.tsx';
import { productDetailData } from '../../src/routes/[lang]/provoz/produkty/products-api.ts';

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
  catalogProductId: id(9),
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
const groupedVariant = {
  active: true,
  attributes: '',
  catalogVariantId: id(7),
  id: '0002 + green',
  name: 'Šroub',
  priceMinor: 0,
  sku: '0011',
};
const siblings = [{ ...groupedVariant, catalogVariantId: id(8), id: '0001', sku: '0010' }, groupedVariant];
const withoutBase = {
  attributes: '',
  catalogVariantId: id(3),
  id: 'unpriced',
  name: 'M8',
  sku: 'SKU-M8',
  unit: 'ks',
} as const;
const groupedProduct = {
  ...productInput,
  catalogProductId: id(2),
  catalogVariantId: id(8),
  id: 'group-01',
  variantRecords: siblings.map(({ active, attributes, id: variantId, name, priceMinor, sku }) => ({
    active,
    attributes,
    availability: 'IN_STOCK',
    id: variantId,
    name,
    priceHistory: [],
    priceMinor,
    sku,
    stockOnHand: 1,
  })),
  variants: [...siblings, withoutBase],
};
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
      businessCode: n === 11 ? 'SYMMY_T26_TRIDA_2' : `VELKO_${n}`,
      catalogRevision: 1,
      definition: {
        acceptedCatalogRevision: 1,
        classificationPurpose: 'test',
        compatibilityContracts: [{ contractId: 'test', version: 1 }],
        created: { actionInvocationId: id(59), actorPrincipalId: id(60), reason: 'test', trustedAt: instant },
        definitionRevisionId: id(52),
        description: 'test',
        displayName: n === 11 ? 'SYMMY_T26_TRIDA_2' : `Velkoobchod ${n}`,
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
const forbidden = {
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:forbidden',
} as const;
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
const additionalGroupIds = new Set(Array.from({ length: 97 }, (_, n) => id(n + 16)));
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
    case id(112): {
      // The only list in the second batch explicitly charges the same amount as the base.
      return found('20', 112);
    }
    case undefined: {
      return found('20');
    }
    default: {
      if (priceGroupRef === undefined || !additionalGroupIds.has(priceGroupRef.resourceId)) {
        throw new Error('Unexpected price group');
      }
      return { ...item, _tag: 'NO_APPLICABLE_PRICE', retryable: false };
    }
  }
};
const owners = (count = 6, first = 10) => {
  const associations = Schema.decodeSync(PriceGroupSourceAssociationsResponseSchema.fields.associations)(
    Array.from({ length: count }, (_, index) => association(first + index)),
  );
  const targets: (typeof PriceListTargetSchema.Encoded)[] = [
    { catalogVariantId: variantRef.resourceId, productId: product.id },
  ];
  const state = {
    configuration: 'akros',
    denied: false,
    foreign: false,
    foreignVariant: false,
    grouped: false,
    groupPrice: exactPrice,
    linksDenied: false,
    linksReady: Effect.void,
    multipleScopes: false,
    targets,
    targetsTenant: tenantId,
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
        if (view?.priceListItems !== undefined && state.linksDenied) {
          return HttpServerResponse.jsonUnsafe(RecordsForbiddenProblemSchema.make(forbidden), { status: 403 });
        }
        const lookup = view?.priceListItems !== undefined;
        if (lookup) {
          yield* state.linksReady;
        }
        return HttpServerResponse.jsonUnsafe({
          actorPrincipalRef: { principalId: id(27), tenantId: lookup ? state.targetsTenant : tenantId },
          canWrite: false,
          movements: [],
          orders: [],
          priceListTargets: lookup ? state.targets : undefined,
          products: lookup ? [] : [state.grouped ? groupedProduct : productInput],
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
          return HttpServerResponse.jsonUnsafe(PriceGroupSourceAssociationsForbiddenProblemSchema.make(forbidden), {
            status: 403,
          });
        }
        const { limit, offset } = payload;
        return HttpServerResponse.jsonUnsafe({
          associations: associations.slice(offset, offset + limit),
          count,
          limit,
          offset,
        });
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
          tenantId: state.foreignVariant ? id(42) : tenant,
        };
        return HttpServerResponse.jsonUnsafe({
          count: 1,
          items: [
            {
              categories: [],
              lifecycle: 'ACTIVE',
              localized,
              media: [],
              name: product.name,
              productRef: { ...productRef, tenantId: tenant },
              revision: 1,
              variants: [
                { lifecycle: 'ACTIVE', localized, options: [], sku: product.sku, variantRef: variant },
                ...(state.grouped
                  ? [
                      {
                        displaySku: groupedVariant.sku,
                        lifecycle: 'ACTIVE',
                        localized,
                        options: [],
                        sku: 'CAT-0011',
                        variantRef: { ...variant, resourceId: groupedVariant.catalogVariantId },
                      },
                    ]
                  : []),
              ],
            },
          ],
        });
      }),
    ),
    HttpRouter.add(pricing.method, pricing.path, () =>
      Effect.gen(function* price() {
        const request = yield* HttpServerRequest.schemaBodyJson(CatalogPagePricesRequestSchema).pipe(Effect.orDie);
        priceRequests.push(request);
        if (request.priceLists !== undefined) {
          const { groups, page } = request.priceLists;
          const counts = groups.map((priceGroupRef) => {
            const active = [id(10), id(11), id(110), id(112)].includes(priceGroupRef.resourceId);
            const variants = state.grouped ? 27 : 1;
            return { priceGroupRef, products: active ? 1 : 0, variants: active ? variants : 0 };
          });
          const visible = state.grouped
            ? [
                item.catalogSelection,
                { productRef, variantRef: { ...variantRef, resourceId: groupedVariant.catalogVariantId } },
              ]
            : [item.catalogSelection];
          const entries =
            page === undefined || counts[0]?.products === 0 || page.offset !== (state.grouped ? 25 : 0)
              ? []
              : visible.map((catalogSelection) => ({ amount: '0', catalogSelection, effectiveFrom: instant }));
          return HttpServerResponse.jsonUnsafe({
            _tag: 'CATALOG_PAGE_PRICED',
            effectiveAt: instant,
            priceLists: { counts, entries },
            prices: [],
          });
        }
        return HttpServerResponse.jsonUnsafe({
          _tag: 'CATALOG_PAGE_PRICED',
          effectiveAt: instant,
          prices: request.compareGroups?.map((priceGroupRef) => state.groupPrice({ ...request, priceGroupRef })) ?? [
            { ...exactPrice(request), ...request.items[0] },
          ],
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
const selectState = (value: string) =>
  Effect.gen(function* changeFilter() {
    const select = document.querySelector('select[name="state"]');
    const trigger = select?.parentElement?.querySelector<HTMLButtonElement>('[data-part="trigger"]');
    const selector = `[role="option"][data-value="${value}"]`;
    yield* acted(() => trigger?.click());
    yield* waitUntil(() => document.querySelector(selector) !== null);
    yield* acted(() => document.querySelector<HTMLElement>(selector)?.click());
  });
// Happy DOM has no layout. Give the real virtualized table a viewport to measure.
beforeEach(() => {
  rstest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
  rstest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
});
afterEach(() => {
  unmountAll();
  rstest.restoreAllMocks();
});

it.live(
  'defaults to exact current SKU prices including zero, with no global counts, customer or group fallback',
  () => {
    const { listRequests, network, priceRequests, selections, state } = owners();
    return Effect.gen(function* comparison() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mountInRoute(<PriceLists product={product} />, { url: '/cs/test' });
      yield* loaded('Základní cena bez skupiny');
      expect(text()).toContain('Pouze ke čtení');
      expect(text()).toContain('SKU-M6');
      expect(text()).toContain('Cena bez DPH');
      expect(buttons('Uložit')).toHaveLength(0);
      expect(text().replaceAll(/\s/gu, ' ')).toContain('20,00 Kč');
      expect(text()).toContain('U některých ceníků nelze cenu pro toto SKU ověřit');
      expect(tableRows()).toEqual([
        expect.stringContaining('T26 · Třída 20,00 Kč'),
        expect.stringContaining('Velkoobchod 1015,012345678 Kč'),
        expect.stringContaining('100 ks0,20 Kč'),
      ]);
      expect(text()).not.toContain('SYMMY_T26_TRIDA_2');
      expect(text()).not.toContain('VELKO_10');
      expect(text()).not.toContain('999');
      expect(listRequests).toEqual([{ ...route, limit: 100, offset: 0 }]);
      expect(selections).toEqual([
        { lifecycles: ['ACTIVE', 'DRAFT'], limit: 1, locale: 'cs', offset: 0, variantId: id(3) },
      ]);
      const base = { channelId: 'B2C', currencyCode: 'CZK', items: [item], marketId: 'cz' };
      expect(priceRequests).toEqual([base, { ...base, compareGroups: [10, 11, 12, 13].map(groupRef) }]);
      state.denied = true;
      yield* click('Obnovit ceníky');
      yield* loaded('K ceníkům nemáte přístup');
      expect(tableRows()).toHaveLength(0);
      expect(text()).not.toContain('Velkoobchod');
      expect(priceRequests).toHaveLength(2);
    });
  },
);

it.live('shows why each other list has no price for the SKU and preserves the choice in links and history', () => {
  const { network, priceRequests, selections } = owners();
  return Effect.gen(function* otherLists() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const { router } = yield* mountInRoute(<PriceLists product={product} />, {
      url: '/cs/katalog/produkty/product-1?tab=priceLists&page=2',
    });
    yield* loaded('Základní cena bez skupiny');
    yield* selectState('all');
    yield* loaded('Bez ceny pro toto SKU');
    expect(router.state.location.searchStr).toContain('state=all');
    expect(router.state.location.searchStr).not.toContain('page=');
    expect(document.querySelector<HTMLAnchorElement>('tbody a')?.search).toContain('state=all');
    expect(tableRows().slice(2, 6)).toEqual([
      expect.stringContaining('Velkoobchod 12—Bez ceny pro toto SKU'),
      expect.stringContaining('Velkoobchod 13—Cenu nebo ceník nelze ověřit'),
      expect.stringContaining('Velkoobchod 15—Zatím neplatí'),
      expect.stringContaining('Velkoobchod 14—Platnost skončila'),
    ]);
    yield* selectState('unverified');
    yield* waitUntil(() => tableRows().length === 2);
    expect(tableRows()[0]).toContain('Velkoobchod 13—Cenu nebo ceník nelze ověřit');
    yield* acted(() => {
      router.history.back();
    });
    yield* loaded('Bez ceny pro toto SKU');
    expect(selections).toHaveLength(1);
    expect(priceRequests).toHaveLength(2);
  });
});

it.live('distinguishes no current list price from an unresolved comparison, with the base price still separate', () => {
  const { network, state } = owners();
  state.groupPrice = () => ({ ...item, _tag: 'NO_APPLICABLE_PRICE', retryable: false });
  return Effect.gen(function* missingPrices() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists product={product} />, { url: '/cs/test' });
    yield* loaded('Žádný ceník teď pro toto SKU nemá platnou cenu');
    expect(text().replaceAll(/\s/gu, ' ')).toContain('Základní cena bez skupiny: 20,00 Kč');
    expect(text()).not.toContain('Velkoobchod');
    state.groupPrice = () => found('999');
    yield* click('Obnovit ceníky');
    yield* loaded('Pro toto SKU se nepodařilo potvrdit žádnou ceníkovou cenu');
    expect(text()).not.toContain('Žádný ceník teď');
    expect(text()).not.toContain('999');
  });
});

it.live(
  'pages the directory without a product read or repeat request and puts current lists first across batches',
  () => {
    const { listRequests, network, priceRequests, selections, views } = owners(101);
    return Effect.gen(function* browse() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const routeParams = { view: 'price-lists' };
      const context = { legalEntityId: id(17), principalId: id(27), tenantId };
      yield* Effect.promise(() => preloadPage({ context, routeParams, search: '?size=100&state=all' }));
      const { router } = yield* mountInRoute(<RecordsPage context={context} routeParams={routeParams} />, {
        url: '/cs/cenotvorba/ceniky?size=100&state=all',
      });
      yield* loaded('Velkoobchod 110');
      expect(tableRows().slice(0, 3)).toEqual([
        expect.stringContaining('T26 · Třída 2'),
        expect.stringContaining('Velkoobchod 10Platný'),
        expect.stringContaining('Velkoobchod 110Platný'),
      ]);
      yield* acted(() => document.querySelector<HTMLElement>('nav [aria-label="Další stránka"]')?.click());
      yield* loaded('Velkoobchod 14');
      expect(tableRows()).toHaveLength(1);
      expect(router.state.location.searchStr).toContain('page=2');
      expect(router.state.location.searchStr).toContain('size=100');
      yield* acted(() => {
        router.history.back();
      });
      yield* loaded('Velkoobchod 110');
      expect(listRequests.map(({ offset }) => offset)).toEqual([0, 100]);
      expect(selections).toHaveLength(0);
      expect(views).toHaveLength(0);
      expect(priceRequests.map((request) => request.priceLists?.groups.length)).toEqual([100, 1]);
    });
  },
);

it.live('shows only lists in force by default and the ended and scheduled ones through the status filter', () => {
  const { network } = owners();
  return Effect.gen(function* directoryStatus() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { url: '/cs/cenotvorba/ceniky' });
    yield* loaded('Velkoobchod 10');
    // 12 and 13 are in force without prices yet; 14 has ended and 15 has not started.
    expect(tableRows()).toEqual([
      expect.stringContaining('T26 · Třída 2'),
      expect.stringContaining('Velkoobchod 10'),
      expect.stringContaining('Velkoobchod 12'),
      expect.stringContaining('Velkoobchod 13'),
    ]);
    yield* selectState('retired');
    yield* loaded('Velkoobchod 14');
    expect(tableRows()).toEqual([expect.stringContaining('Velkoobchod 14')]);
    yield* selectState('all');
    yield* loaded('Velkoobchod 15');
    expect(tableRows()).toHaveLength(6);
  });
});

it.live('says that no list is active when every stored list has ended', () => {
  const { network } = owners(1, 14);
  return Effect.gen(function* onlyEnded() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { url: '/cs/cenotvorba/ceniky' });
    yield* loaded('Žádný ceník teď neplatí.');
    expect(text()).not.toContain('Velkoobchod 14');
  });
});

it.live('matches the translated name in a shared English price list search', () => {
  const { network } = owners();
  return Effect.gen(function* localizedSearch() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { language: 'en', url: '/en/cenotvorba/ceniky?q=Class+2' });
    yield* loaded('T26 · Class 2');
    expect(tableRows()).toEqual([expect.stringContaining('T26 · Class 2')]);
    expect(text()).not.toContain('SYMMY_T26_TRIDA_2');
  });
});

it.live(
  'restores a filtered list, opens its canonical link and resolves its exact SKU and zero price on a cold link',
  () => {
    const { network, priceRequests, selections, views } = owners();
    return Effect.gen(function* inspectList() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const url = '/cs/cenotvorba/ceniky?q=0011&state=current&sort=products&size=100';
      const { router } = yield* mountInRoute(<PriceLists />, { url });
      yield* loaded('T26 · Třída 2');
      expect(tableRows()).toHaveLength(1);
      const path = `/cs/cenotvorba/ceniky/${id(11)}`;
      const anchor = document.querySelector<HTMLAnchorElement>('tbody a');
      expect(anchor?.getAttribute('href')).toContain(path);
      yield* acted(() => anchor?.click());
      yield* waitUntil(() => router.state.location.pathname === path);
      const { href } = router.state.location;
      expect(href).toContain('q=0011');
      yield* Effect.sync(unmountAll);
      const routeParams = { id: id(11), view: 'price-lists' };
      yield* mountInRoute(<RecordsPage routeParams={routeParams} />, { url: `${href}&itemsSort=lowest&itemsSize=50` });
      yield* loaded('SKU-M6');
      expect(tableRows()).toEqual([expect.stringContaining('SKU-M6Šroub0,00 Kč')]);
      expect(text()).toContain('Produkty: 1 · SKU: 1');
      expect(views).toEqual([
        {
          limit: 0,
          ordersLimit: 0,
          priceListItems: [
            { catalogProductId: productRef.resourceId, catalogVariantId: variantRef.resourceId, skus: [product.sku] },
          ],
          totals: [],
        },
      ]);
      const link = document.querySelector<HTMLAnchorElement>('tbody a');
      expect(link?.textContent).toBe(product.name);
      expect(document.querySelectorAll('tbody a')).toHaveLength(1);
      expect(link?.getAttribute('href')).toContain('/cs/katalog/produkty/product-1?');
      expect(new URLSearchParams(link?.search).has('variantId')).toBe(false);
      expect(selections.map((request) => request.productIds)).toEqual([[productRef.resourceId]]);
      expect(priceRequests.at(-1)?.priceLists).toMatchObject({
        groups: [groupRef(11)],
        page: { limit: 50, offset: 0, sort: 'lowest' },
      });
      const back = document.querySelector<HTMLAnchorElement>('header a')?.getAttribute('href');
      expect(back).toContain('/cs/cenotvorba/ceniky?');
      expect(back).toContain('q=0011');
      expect(back).toContain('sort=products');
      expect(back).not.toContain('itemsSort');
    });
  },
);

it.live(
  'opens the exact local variant on a copied English link and restores both price-list pages and selections',
  () => {
    const { network, selections, state, views } = owners();
    state.grouped = true;
    state.targets.unshift({
      catalogVariantId: groupedVariant.catalogVariantId,
      productId: groupedProduct.id,
      variantId: groupedVariant.id,
    });
    return Effect.gen(function* navigate() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const listPath = `/en/cenotvorba/ceniky/${id(11)}`;
      const filters =
        'q=0011+%26+M6&guide=1&productId=product-1&variantId=0001&state=current&sort=name&page=3&size=100&itemsPage=2&itemsSize=25&itemsSort=highest';
      const { router } = yield* mountInRoute(<PriceLists id={id(11)} />, {
        language: 'en',
        url: `${listPath}?${filters}&returnUrl=https://invalid.example&create=1`,
      });
      yield* loaded('SKU-M6');
      expect(selections).toEqual([
        { lifecycles: ['ACTIVE', 'DRAFT'], limit: 1, locale: 'en', offset: 0, productIds: [productRef.resourceId] },
      ]);
      expect(views).toHaveLength(1);
      expect(views[0]?.priceListItems).toEqual([
        { catalogProductId: productRef.resourceId, catalogVariantId: variantRef.resourceId, skus: [product.sku] },
        {
          catalogProductId: productRef.resourceId,
          catalogVariantId: groupedVariant.catalogVariantId,
          skus: ['0011', 'CAT-0011'],
        },
      ]);
      const links = [...document.querySelectorAll<HTMLAnchorElement>('tbody a')];
      expect(links.map((link) => link.textContent)).toEqual([product.name, groupedVariant.name]);
      const link = Option.getOrThrow(Option.fromNullishOr(links[1]));
      const href = Option.getOrThrow(Option.fromNullishOr(link.getAttribute('href')));
      const path = `/en/katalog/produkty/${groupedProduct.id}`;
      expect(link.pathname).toBe(path);
      expect(new URLSearchParams(link.search).get('variantId')).toBe(groupedVariant.id);
      expect(href).not.toContain('invalid.example');
      expect(href).not.toContain('create');
      yield* acted(() => link.click());
      yield* waitUntil(() => router.state.location.pathname === path);
      expect(new URLSearchParams(router.state.location.searchStr).get('variantId')).toBe(groupedVariant.id);
      yield* acted(() => {
        router.history.back();
      });
      yield* waitUntil(() => router.state.location.pathname === listPath);
      expect(new URLSearchParams(router.state.location.searchStr).get('itemsPage')).toBe('2');
      yield* Effect.sync(unmountAll);

      // A new tab has no router history or in-memory selection.
      productDetailData.invalidate();
      const context = { legalEntityId: id(17), principalId: id(27), tenantId };
      const routeParams = yield* Schema.decodeUnknownEffect(ProductDetailPageRouteParams)({
        id: link.pathname.split('/').at(-1),
      });
      const detail = yield* mountInRoute(<ProductDetailRoute context={context} routeParams={routeParams} />, {
        language: 'en',
        path: 'katalog/produkty/$id',
        url: href,
      });
      yield* waitUntil(() => document.querySelector('[data-variant-target="selected"]') !== null);
      expect(
        document.querySelector<HTMLInputElement>('[data-variant-target="selected"] input[name^="variant-sku-"]')?.value,
      ).toBe('0011');
      expect(views.at(-1)?.productId).toBe(groupedProduct.id);
      expect(buttons('Back to products')).toHaveLength(0);
      yield* click('Back to price list');
      yield* waitUntil(() => detail.router.state.location.pathname === listPath);
      expect(Object.fromEntries(new URLSearchParams(detail.router.state.location.searchStr))).toEqual(
        Object.fromEntries(new URLSearchParams(filters)),
      );
    });
  },
);

it.live('opens the exact price-list SKU on the product even when the variant has no local base price', () => {
  const { network, selections, state } = owners();
  state.grouped = true;
  return Effect.gen(function* openUnpriced() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    productDetailData.invalidate();
    const context = { legalEntityId: id(17), principalId: id(27), tenantId };
    const routeParams = yield* Schema.decodeUnknownEffect(ProductDetailPageRouteParams)({ id: groupedProduct.id });
    yield* mountInRoute(<ProductDetailRoute context={context} routeParams={routeParams} />, {
      path: 'katalog/produkty/$id',
      url: `/cs/katalog/produkty/${groupedProduct.id}?priceListId=${id(11)}&variantId=${withoutBase.id}`,
    });
    yield* loaded(withoutBase.sku);
    expect(buttons('Zpět na ceník')).toHaveLength(1);
    expect(selections.map((request) => request.variantId)).toEqual([withoutBase.catalogVariantId]);
    expect(text()).toContain('Pouze ke čtení');
  });
});

it.live(
  'shows the prices before a slow product lookup finishes, then adds the link without fetching prices again',
  () => {
    const { network, priceRequests, state, views } = owners();
    return Effect.gen(function* slowProductLinks() {
      const release = yield* Deferred.make<boolean>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, true));
      state.linksReady = Deferred.await(release).pipe(Effect.asVoid);
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mountInRoute(<PriceLists id={id(11)} />, { url: `/cs/cenotvorba/ceniky/${id(11)}` });
      yield* waitUntil(() => views.length === 1 && tableRows().length === 1);
      expect(tableRows()).toEqual([expect.stringContaining('SKU-M6Šroub0,00 Kč')]);
      expect(document.querySelector('tbody a')).toBeNull();
      yield* Deferred.succeed(release, true);
      yield* waitUntil(() => document.querySelector('tbody a') !== null);
      yield* networkIdle;
      expect(priceRequests).toHaveLength(1);
      expect(views).toHaveLength(1);
    });
  },
);

it.live('rejects a Catalog variant from a different tenant before any local lookup', () => {
  const { network, state, views } = owners();
  state.foreignVariant = true;
  return Effect.gen(function* foreignVariant() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists id={id(11)} />, { url: `/cs/cenotvorba/ceniky/${id(11)}` });
    yield* loaded('Cenu nebo ceník nelze ověřit');
    expect(views).toHaveLength(0);
    expect(tableRows()).toHaveLength(0);
  });
});

it.live('does not request a substitute when Catalog returns only a sibling', () => {
  const { network, state, views } = owners();
  state.wrongVariant = true;
  return Effect.gen(function* missingVariant() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists id={id(11)} />, { url: `/cs/cenotvorba/ceniky/${id(11)}` });
    yield* loaded('Položka není v katalogu dostupná');
    expect(views).toHaveLength(0);
    expect(document.querySelector('tbody a')).toBeNull();
  });
});

for (const reason of ['missing', 'ambiguous', 'foreign', 'denied'] as const) {
  it.live(`keeps the zero price readable without a link when the local identity is ${reason}`, () => {
    const { network, state, views } = owners();
    if (reason === 'missing') {
      state.targets = [];
    } else if (reason === 'ambiguous') {
      state.targets.push({ catalogVariantId: variantRef.resourceId, productId: 'other' });
    } else if (reason === 'foreign') {
      state.targetsTenant = id(42);
    } else {
      state.linksDenied = true;
    }
    return Effect.gen(function* noGuess() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mountInRoute(<PriceLists id={id(11)} />, { url: `/cs/cenotvorba/ceniky/${id(11)}` });
      yield* loaded(product.sku);
      expect(views).toHaveLength(1);
      expect(tableRows()).toEqual([expect.stringContaining('SKU-M6Šroub0,00 Kč')]);
      expect(document.querySelector('tbody a')).toBeNull();
      expect(buttons('Uložit')).toHaveLength(0);
      if (reason !== 'missing') {
        expect(text()).toContain(
          reason === 'denied' ? 'K detailům produktů nemáte přístup' : 'Odkazy na produkty se nepodařilo načíst',
        );
      }
    });
  });
}

it.live('never guesses another company, variant, tenant or pricing scope', () => {
  const { listRequests, network, priceRequests, state } = owners();
  state.configuration = 'other';
  return Effect.gen(function* boundaries() {
    yield* Layer.build(network);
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
    expect(priceRequests.filter((request) => request.priceLists === undefined)).toHaveLength(0);
  });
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
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists />, { url: '/cs/test' });
    yield* loaded('Velkoobchod 10');
    yield* pick('SKU-M6');
    yield* loaded('Základní cena bez skupiny');
    expect(views).toEqual([
      { importedVia: 'symmy', limit: 20, ordersLimit: 0, summary: true, totals: [] },
      { limit: 1, ordersLimit: 0, productIds: [product.id], totals: [] },
    ]);
    yield* click('Zobrazit jen ceníky');
    yield* loaded('Velkoobchod 10');
    expect(text()).not.toContain('Cena bez DPH');
    expect(priceRequests).toHaveLength(4);
  });
});

it.live('requires an explicit choice and can compare a grouped SKU even before it has a local price', () => {
  const { network, priceRequests, selections, state } = owners();
  state.grouped = true;
  const grouped = Schema.decodeSync(ProductRecordSchema)({
    ...productInput,
    variantRecords: [{ ...withBase, active: true, availability: 'IN_STOCK', priceHistory: [], stockOnHand: 1 }],
    variants: [withBase, withoutBase],
  });
  return Effect.gen(function* choose() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const { router } = yield* mountInRoute(<PriceLists product={grouped} />, { url: '/cs/test' });
    yield* loaded('Vyberte variantu, aby se zobrazily její ceny');
    expect(tableRows()).toHaveLength(0);
    expect(priceRequests).toHaveLength(0);
    expect(selections).toHaveLength(0);
    yield* pick('SKU-M8');
    yield* loaded('Základní cena bez skupiny');
    expect(text()).toContain('SKU-M8');
    expect(router.state.location.searchStr).toContain('variantId=unpriced');
    expect(selections.map(({ variantId }) => variantId)).toEqual([id(3)]);
    expect(priceRequests).toHaveLength(2);
    expect(text()).toContain('T26 · Třída 2');
    state.groupPrice = ({ items, priceGroupRef }) => {
      const selected = Option.getOrThrow(Option.fromNullishOr(items[0]));
      return priceGroupRef?.resourceId === id(12)
        ? { ...found('17', 12), ...selected }
        : { ...selected, _tag: 'NO_APPLICABLE_PRICE', retryable: false };
    };
    yield* pick('SKU-M6');
    yield* loaded('Velkoobchod 12');
    expect(selections.map(({ variantId }) => variantId)).toEqual([id(3), id(7)]);
    expect(text()).not.toContain('T26 · Třída 2');
    expect(tableRows()[0]).toContain('Velkoobchod 1217,00 Kč');
    expect(router.state.location.searchStr).toContain('variantId=priced');
    expect(router.state.location.searchStr).toContain('tab=priceLists');
  });
});

it.live('reopens a shared comparison, batches over 100 active groups, and does not reload prices for the guide', () => {
  const { network, priceRequests, selections, views } = owners(103);
  const counts = () =>
    priceRequests.flatMap(({ compareGroups }) => (compareGroups === undefined ? [] : [compareGroups.length]));
  return Effect.gen(function* share() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const { router } = yield* mountInRoute(<PriceLists />, {
      url: '/cs/cenotvorba/ceniky?productId=product-1&variantId=product-1&size=50',
    });
    yield* loaded('Základní cena bez skupiny');
    expect(counts()).toEqual([100, 1]);
    expect(views).toEqual([{ limit: 1, ordersLimit: 0, productIds: [product.id], totals: [] }]);
    expect(tableRows()[0]).toContain('T26 · Třída 20,00 Kč');
    expect(tableRows()[2]).toContain('Velkoobchod 11220,00 Kč');
    expect(tableRows()).toHaveLength(4);
    const link = document.querySelector<HTMLAnchorElement>('tbody a')?.getAttribute('href');
    expect(link).toContain('productId=product-1');
    expect(link).toContain('variantId=product-1');
    yield* click('Jak ověřit cenu v e-shopu');
    yield* loaded('Pro stejné SKU');
    expect(router.state.location.searchStr).toContain('guide=1');
    expect(counts()).toEqual([100, 1]);
    expect(selections).toHaveLength(1);
  });
});

it.live('never replaces an invalid variant from a shared URL with the only variant of the product', () => {
  const { network, selections } = owners();
  return Effect.gen(function* invalid() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<PriceLists product={product} />, {
      url: `/cs/katalog/produkty/product-1?tab=priceLists&variantId=${'a'.repeat(301)}&q=0011`,
    });
    yield* loaded('Položku nelze jednoznačně');
    expect(tableRows()).toHaveLength(0);
    expect(selections).toHaveLength(0);
    expect(text()).not.toContain('Základní cena bez skupiny');
  });
});

it.live(
  'reopens the last available price page when a shared page has expired without changing the directory filters',
  () => {
    const { network, priceRequests, selections } = owners();
    return Effect.gen(function* reopen() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const { router } = yield* mountInRoute(<PriceLists id={id(11)} />, {
        url: `/cs/cenotvorba/ceniky/${id(11)}?q=0011&itemsPage=3&itemsSort=lowest&itemsSize=25`,
      });
      yield* loaded('SKU-M6');
      const params = new URLSearchParams(router.state.location.searchStr);
      expect(params.has('itemsPage')).toBe(false);
      expect(params.get('q')).toBe('0011');
      expect(params.get('itemsSort')).toBe('lowest');
      expect(priceRequests.map(({ priceLists }) => priceLists?.page?.offset)).toEqual([50, 0]);
      expect(selections).toHaveLength(1);
    });
  },
);
