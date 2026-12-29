// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  PriceGroupSourceAssociationsApi,
  PriceGroupSourceAssociationsForbiddenProblemSchema,
} from '@app/price-group-catalog/apis/price-group-source-associations';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { pricingApi } from '@app/pricing/api';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterEach, expect, it } from 'effect-rstest';
import { RecordsApi, RecordsResponseSchema } from '../../shared/apis/records.ts';
import ProductDetailRoute, {
  ProductDetailPageRouteParams,
} from '../../src/routes/[lang]/provoz/produkty/[id]/page.tsx';
import { productDetailData } from '../../src/routes/[lang]/provoz/produkty/products-api.ts';
import { mountInRoute } from '../support/module-ui.ts';

const context = {
  legalEntityId: 'company-1',
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const instant = '2026-10-15T10:00:00Z';
const records = Schema.decodeUnknownSync(RecordsResponseSchema)({
  actorPrincipalRef: { principalId: context.principalId, tenantId: context.tenantId },
  canWrite: false,
  indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 0, productCount: 1, stockValueMinor: 0 },
  movements: [],
  orders: [],
  products: [
    {
      active: true,
      category: 'IT',
      createdAt: instant,
      currentPriceMinor: 0,
      id: 'product-1',
      importedVia: 'symmy',
      lowStock: false,
      lowStockThreshold: 0,
      name: 'product-name',
      priceHistory: [],
      sku: 'PRODUCT-1',
      stockOnHand: 0,
      stockValueMinor: 0,
      unit: 'ks',
      updatedAt: instant,
    },
  ],
  revision: 1,
});
const bases = {
  merchandise: '/merchandise-api',
  'price-group-catalog': '/price-group-catalog-api',
  pricing: '/pricing-api',
  'symmy-integration': '/symmy-integration-api',
} as const;
const api = RecordsApi.prefix(bases.merchandise);
const owner = HttpApiBuilder.group(api, 'records', (group) => group.handle('execute', () => Effect.succeed(records)));
const source = symmyIntegrationApi.groups.symmyCompanyStockSource.endpoints.execute.prefix(bases['symmy-integration']);
const lists = PriceGroupSourceAssociationsApi.groups.priceGroupSourceAssociations.endpoints.execute.prefix(
  bases['price-group-catalog'],
);
const scopes = pricingApi.prefix(bases.pricing).groups.externalPriceSourceScopes.endpoints.execute;
const forbidden = PriceGroupSourceAssociationsForbiddenProblemSchema.make({
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:forbidden',
});
const network = browserNetwork(
  shellGatewayIssuer(bases).application,
  serveApi(api, owner),
  HttpRouter.add(source.method, source.path, () =>
    Effect.succeed(HttpServerResponse.jsonUnsafe({ customerConfigurationIds: ['akros'] })),
  ),
  HttpRouter.add(scopes.method, scopes.path, () =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe({
        scopes: [
          {
            channelId: 'B2C',
            currencyCode: 'CZK',
            marketId: 'cz',
            unitId: '00000000-0000-4000-8000-000000000004',
            unitQuantity: '1',
          },
        ],
      }),
    ),
  ),
  HttpRouter.add(lists.method, lists.path, () =>
    Effect.succeed(HttpServerResponse.jsonUnsafe(forbidden, { status: 403 })),
  ),
);

afterEach(unmountAll);

const routeParams = Schema.decodeSync(ProductDetailPageRouteParams)({ id: 'gone' });
const missingProduct = (search: string) =>
  Effect.gen(function* openMissing() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    productDetailData.invalidate();
    const { router } = yield* mountInRoute(<ProductDetailRoute context={context} routeParams={routeParams} />, {
      path: 'katalog/produkty/$id',
      url: `/cs/katalog/produkty/gone?${search}`,
    });
    yield* waitUntil(() => text().includes('Produkt nebyl nalezen'));
    return router;
  });

it.live('returns from a missing product to the same Czech list, carrying only its filters and page', () =>
  Effect.gen(function* returnToList() {
    const list = '00000000-0000-4000-8000-000000000011';
    const filters = '?q=0011&itemsPage=3&itemsSort=lowest&returnUrl=https://invalid.example&create=1';
    const router = yield* missingProduct(`priceListId=${list}&priceListSearch=${encodeURIComponent(filters)}`);
    expect(buttons('Zpět na produkty')).toHaveLength(0);
    yield* acted(() => buttons('Zpět na ceník')[0]?.click());
    yield* waitUntil(() => router.state.location.pathname === `/cs/cenotvorba/ceniky/${list}`);
    expect(Object.fromEntries(new URLSearchParams(router.state.location.searchStr))).toEqual({
      itemsPage: '3',
      itemsSort: 'lowest',
      q: '0011',
    });
  }),
);

it.live('rejects arbitrary return paths and keeps the ordinary product directory destination', () =>
  Effect.gen(function* returnToDirectory() {
    const router = yield* missingProduct(
      'priceListId=..%2Fother&returnUrl=https://invalid.example&products=%3Fq%3D0011',
    );
    expect(buttons('Zpět na ceník')).toHaveLength(0);
    yield* acted(() => buttons('Zpět na produkty')[0]?.click());
    yield* waitUntil(() => router.state.location.pathname === '/cs/katalog/produkty');
    expect(router.state.location.searchStr).toBe('?q=0011');
  }),
);

it.live('lets read-only staff open Ceníky from an imported product and respects price-list denial', () =>
  Effect.gen(function* navigate() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    productDetailData.invalidate();
    const { router } = yield* mountInRoute(<ProductDetailRoute context={context} />, {
      path: 'provoz/produkty/$id',
      url: '/cs/provoz/produkty/product-1',
    });
    yield* waitUntil(() => buttons('Ceníky').length === 1);
    expect(buttons('Obnovit ceníky')).toHaveLength(0);
    yield* acted(() => buttons('Ceníky')[0]?.click());
    yield* waitUntil(() => text().includes('K ceníkům nemáte přístup'));
    yield* networkIdle;
    expect(router.state.location.searchStr).toContain('tab=priceLists');
    expect(text()).toContain('Pouze ke čtení');
    expect(buttons('Uložit')).toHaveLength(0);
  }),
);
