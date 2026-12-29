// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { RecordsApi, RecordsRequestSchema } from '../../shared/apis/records.ts';
import { RecordsPage, preloadPage } from '../../src/routes/[lang]/provoz/produkty/page.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const path = '/cs/katalog/kategorie';
const view = 'storefront-categories';
const context = {
  legalEntityId: 'company-a',
  principalId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};
const categories = Array.from({ length: 52 }, (_, index) => ({
  hasChildren: index === 0,
  id: `tree-${index}`,
  name: index === 0 ? 'Díly' : `Šrouby ${index}`,
  parentId: index === 0 ? null : 'tree-0',
  position: index,
  published: index !== 2,
  slug: `dily-${index}`,
}));
const bases = { merchandise: '/merchandise-api' } as const;
const endpoint = RecordsApi.groups.records.endpoints.execute.prefix(bases.merchandise);
const fixture = (canManageCatalog: boolean, showCatalogTranslations = true) => {
  const requests: (typeof RecordsRequestSchema.Type)['view'][] = [];
  const network = browserNetwork(
    shellGatewayIssuer(bases).application,
    HttpRouter.add(endpoint.method, endpoint.path, () =>
      Effect.gen(function* read() {
        const payload = yield* HttpServerRequest.schemaBodyJson(RecordsRequestSchema).pipe(Effect.orDie);
        requests.push(payload.view);
        return HttpServerResponse.jsonUnsafe({
          actorPrincipalRef: { principalId: context.principalId, tenantId: context.tenantId },
          canManageCatalog,
          canWrite: !canManageCatalog,
          categories: categories.map((node) =>
            node.id === payload.view?.categoryId ? { ...node, description: `Detail ${node.name}` } : node,
          ),
          movements: [],
          orders: [],
          products: [],
          revision: 3,
          showCatalogTranslations,
        });
      }),
    ),
  );
  return { network, requests };
};

beforeEach(() => {
  rstest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
  rstest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
});
afterEach(() => {
  unmountAll();
  rstest.restoreAllMocks();
});

it.live(
  'reopens a paged subcategory beyond the old cut-off and reads the selected detail without loading Products',
  () => {
    const { network, requests } = fixture(false);
    return Effect.gen(function* open() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const search = '?q=srouby&page=2&size=50&sort=name';
      const routeParams = { view };
      yield* Effect.promise(() => preloadPage({ context, routeParams, search }));
      const { router } = yield* mountInRoute(<RecordsPage context={context} routeParams={routeParams} />, {
        url: path + search,
      });
      yield* waitUntil(() => text().includes('Šrouby 51'));
      expect(document.querySelector('tbody')?.textContent).toContain('Šrouby 51Díly');
      expect(buttons('Nová kategorie')).toHaveLength(0);
      const anchor = document.querySelector<HTMLAnchorElement>('tbody a');
      expect(anchor?.getAttribute('href')).toContain(`${path}/tree-51?`);
      yield* acted(() => anchor?.click());
      yield* waitUntil(() => router.state.location.pathname === `${path}/tree-51`);
      const { href } = router.state.location;
      expect(href).toContain('page=2');
      yield* Effect.sync(unmountAll);
      yield* mountInRoute(<RecordsPage context={context} routeParams={{ id: 'tree-51', view }} />, { url: href });
      yield* waitUntil(() => text().includes('Detail Šrouby 51'));
      yield* networkIdle;
      expect(document.querySelector('#category-name')).toBeNull();
      expect(buttons('Smazat kategorii')).toHaveLength(0);
      const back = document.querySelector('header a')?.getAttribute('href');
      expect(back?.split('?')[0]).toBe(path);
      expect(back).toContain('q=srouby');
      expect(back).toContain('page=2');
      const directory = { includeCategories: true, limit: 0, ordersLimit: 0, totals: [] };
      expect(requests).toEqual([directory, { ...directory, categoryId: 'tree-51' }]);
    });
  },
);

it.live('cannot grant editor access via a creation link, even when warehouse writes are allowed', () => {
  const { network } = fixture(false);
  return Effect.gen(function* denied() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(<RecordsPage context={context} routeParams={{ view }} />, {
      url: `${path}?create=1&canManageCatalog=true&state=hidden`,
    });
    yield* waitUntil(() => text().includes('K této sekci nemáte oprávnění.'));
    expect(document.querySelector('#new-category-name')).toBeNull();
    expect(document.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(document.querySelector('tbody')?.textContent).toContain('Šrouby 2');
  });
});

it.live.each([false, true])(
  'a direct link takes the translation fields from the company, not the URL (translations: %s)',
  (showTranslations) => {
    const { network, requests } = fixture(true, showTranslations);
    return Effect.gen(function* edit() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mountInRoute(<RecordsPage context={context} routeParams={{ id: 'tree-2', view }} />, {
        url: `${path}/tree-2?showCatalogTranslations=${!showTranslations}`,
      });
      yield* waitUntil(() => document.querySelector<HTMLInputElement>('#category-name')?.value === 'Šrouby 2');
      expect(document.querySelector<HTMLTextAreaElement>('#category-description')?.value).toBe('Detail Šrouby 2');
      expect(document.querySelector('#category-name-en') !== null).toBe(showTranslations);
      expect(requests).toHaveLength(1);
    });
  },
);
