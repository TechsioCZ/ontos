// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { pinDocumentNavigationModules } from '@app/shared-contracts';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { RecordsApi, RecordsRequestSchema } from '../../shared/apis/records.ts';
import { RecordsPage, preloadPage } from '../../src/routes/[lang]/provoz/produkty/page.tsx';
import ProductDetailRoute, {
  ProductDetailPageRouteParams,
} from '../../src/routes/[lang]/provoz/produkty/[id]/page.tsx';
import {
  categoryChoicesData,
  productDetailData,
  productListData,
} from '../../src/routes/[lang]/provoz/produkty/products-api.ts';
import { mountInRoute } from '../support/module-ui.ts';

const path = '/cs/katalog/produkty';
const context = {
  legalEntityId: 'company-a',
  principalId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};
const instant = '2026-10-15T10:00:00Z';
const product = {
  active: true,
  category: 'Díly',
  categoryId: 'tree-1',
  createdAt: instant,
  currentPriceMinor: 1200,
  id: 'product-1',
  importedVia: 'symmy',
  lowStock: true,
  lowStockThreshold: 2,
  name: 'Šroub 0011',
  priceHistory: [],
  sku: '0011',
  stockOnHand: 1,
  stockValueMinor: 1200,
  unit: 'ks',
  updatedAt: instant,
};
const bases = { merchandise: '/merchandise-api' } as const;
const endpoint = RecordsApi.groups.records.endpoints.execute.prefix(bases.merchandise);
const fixture = () => {
  const requests: (typeof RecordsRequestSchema.Type)['view'][] = [];
  const network = browserNetwork(
    shellGatewayIssuer(bases).application,
    HttpRouter.add(endpoint.method, endpoint.path, () =>
      Effect.gen(function* read() {
        const { view } = yield* HttpServerRequest.schemaBodyJson(RecordsRequestSchema).pipe(Effect.orDie);
        requests.push(view);
        return HttpServerResponse.jsonUnsafe({
          actorPrincipalRef: { principalId: context.principalId, tenantId: context.tenantId },
          canWrite: false,
          categoryTrails: [{ id: 'tree-1', trail: 'Díly / Šrouby' }],
          erpReportedOrderCount: 0,
          hasCategoryTree: true,
          indicators: {
            lowStockCount: 1,
            openOrderValueMinor: 0,
            orderCount: 0,
            productCount: 120,
            stockValueMinor: 0,
          },
          movements: [],
          orders: [],
          productCategories: [],
          products: view?.includeProductCategories === true ? [] : [product],
          revision: 3,
          symmyProductCount: 120,
          totalOrders: 0,
          totalProducts: 120,
        });
      }),
    ),
  );
  return { network, pages: () => requests.filter((view) => view?.summary === true) };
};

beforeEach(() => {
  rstest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
  rstest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
  categoryChoicesData.invalidate();
  productListData.invalidate();
  productDetailData.invalidate();
  pinDocumentNavigationModules(['merchandise'], document);
});
afterEach(() => {
  unmountAll();
  rstest.restoreAllMocks();
});
const searchInput = () =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>('input[type="search"]')));

it.live(
  'opens the actual filtered page once, has a shareable product link, and returns to the same directory from a fresh detail',
  () => {
    const { network, pages } = fixture();
    return Effect.gen(function* restore() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const search = '?categoryId=tree-1&imported=1&lowStock=1&page=2&q=0011&size=100&sort=sku';
      yield* Effect.promise(() => preloadPage({ context, routeParams: {}, search }));
      const { router } = yield* mountInRoute(<RecordsPage context={context} />, { url: path + search });
      yield* waitUntil(() => text().includes(product.name));
      yield* networkIdle;
      expect(pages()).toHaveLength(1);
      expect(pages()[0]).toMatchObject({
        categoryId: 'tree-1',
        categoryTrails: true,
        importedVia: 'symmy',
        limit: 100,
        lowStockOnly: true,
        offset: 100,
        productSort: 'sku',
        search: '0011',
      });
      expect(searchInput().value).toBe('0011');
      expect(buttons('Ceníky')).toHaveLength(0);
      expect(buttons('Kategorie e-shopu')).toHaveLength(0);
      const anchor = document.querySelector<HTMLAnchorElement>('tbody a');
      expect(anchor?.getAttribute('href')).toContain(`${path}/product-1?`);
      yield* acted(() => anchor?.click());
      yield* waitUntil(() => router.state.location.pathname === `${path}/product-1`);
      const { href } = router.state.location;
      expect(new URLSearchParams(router.state.location.searchStr).get('products')).toBe(search);
      yield* Effect.sync(unmountAll);
      const routeParams = yield* Schema.decodeUnknownEffect(ProductDetailPageRouteParams)({
        id: router.state.location.pathname.split('/').at(-1),
      });
      const detail = yield* mountInRoute(<ProductDetailRoute context={context} routeParams={routeParams} />, {
        path: 'katalog/produkty/$id',
        url: href,
      });
      yield* waitUntil(() => buttons('Zpět na produkty').length === 1);
      yield* acted(() => buttons('Zpět na produkty')[0]?.click());
      yield* waitUntil(() => detail.router.state.location.pathname === path);
      expect(detail.router.state.location.searchStr).toBe(search);
    });
  },
);

it.live(
  'editing a product filter persists the search and resets pagination; browser Back restores both controls and rows',
  () => {
    const { network, pages } = fixture();
    return Effect.gen(function* edit() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const { router } = yield* mountInRoute(<RecordsPage context={context} />, { url: `${path}?page=2&size=100` });
      yield* waitUntil(() => text().includes(product.name));
      yield* acted(() => {
        const input = searchInput();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'M6 & M8');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      yield* waitUntil(() => pages().at(-1)?.search === 'M6 & M8');
      const params = new URLSearchParams(router.state.location.searchStr);
      expect(params.get('q')).toBe('M6 & M8');
      expect(params.has('page')).toBe(false);
      expect(params.get('size')).toBe('100');
      yield* acted(() => {
        void router.navigate({ href: `${path}?q=0011&page=2&size=100` });
      });
      yield* waitUntil(() => searchInput().value === '0011' && pages().at(-1)?.offset === 100);
      yield* acted(() => {
        router.history.back();
      });
      yield* waitUntil(() => searchInput().value === 'M6 & M8' && text().includes(product.name));
      expect(router.state.location.searchStr).not.toContain('page=');
    });
  },
);

it.live('a shared link for an unavailable tag never displays the full product list as its result', () => {
  const { network, pages } = fixture();
  return Effect.gen(function* missingTag() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const search = '?tag=unknown&q=0011';
    yield* Effect.promise(() => preloadPage({ context, routeParams: {}, search }));
    const { router } = yield* mountInRoute(<RecordsPage context={context} />, { url: path + search });
    yield* waitUntil(() => text().includes('Štítky se nepodařilo načíst'));
    yield* networkIdle;
    expect(text()).not.toContain(product.name);
    expect(pages().every((view) => view?.taggedProductIds?.length === 0)).toBe(true);
    yield* acted(() => buttons('Zrušit filtry')[0]?.click());
    yield* waitUntil(() => text().includes(product.name));
    expect(router.state.location.searchStr).toBe('');
  });
});
