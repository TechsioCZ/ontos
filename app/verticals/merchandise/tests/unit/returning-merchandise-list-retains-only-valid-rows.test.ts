// @rstest-environment happy-dom
import { text, unmountAll } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  networkQuietExcept,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { moduleChangeEvent, moduleWriteEvent, pageDataScopeKey } from '@app/shared-contracts/page-data';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Deferred, Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { beforeEach, expect, it, rstest } from 'effect-rstest';
import { act, createElement } from 'react';
import { RecordsApi, RecordsResponseSchema } from '../../shared/apis/records.ts';
import {
  firstOrdersPage,
  orderCountsData,
  orderDetailData,
  ordersPageData,
  useOrders,
} from '../../src/routes/[lang]/prodej/objednavky/orders-records.ts';
import { firstProductPage, productListData } from '../../src/routes/[lang]/provoz/produkty/products-api.ts';
import { useProductPage } from '../../src/routes/[lang]/provoz/produkty/product-list-page.ts';
import { browserRuntime } from '../../src/runtime/browser-effect-runtime.ts';
import { mountInRoute } from '../support/module-ui.ts';

const context = { legalEntityId: 'company-1', principalId: 'principal-1', tenantId: 'tenant-1' };
const instant = '2026-10-15T10:00:00Z';
const records = Schema.decodeSync(RecordsResponseSchema)({
  actorPrincipalRef: {
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  canManageCatalog: true,
  canWrite: true,
  erpReportedOrderCount: 0,
  indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 1, productCount: 1, stockValueMinor: 100 },
  movements: [],
  orders: [
    {
      createdAt: instant,
      id: 'order-1',
      lines: [
        { productId: 'product-1', productName: 'Cable', quantity: 1, sku: 'CABLE', unitPriceMinor: 100, vatRate: 21 },
      ],
      number: 'ORD-1',
      partyId: 'party-1',
      status: 'NEW',
      totalMinor: 100,
      totalVatMinor: 21,
      updatedAt: instant,
    },
  ],
  products: [
    {
      active: true,
      category: 'IT',
      createdAt: instant,
      currentPriceMinor: 100,
      id: 'product-1',
      lowStock: false,
      lowStockThreshold: 0,
      name: 'Cable',
      priceHistory: [],
      sku: 'CABLE',
      stockOnHand: 1,
      stockValueMinor: 100,
      unit: 'ks',
      updatedAt: instant,
    },
  ],
  revision: 7,
  symmyProductCount: 0,
  totalOrders: 1,
  totalProducts: 0,
});
const Api = RecordsApi.prefix('/merchandise-api');
const network = (read: (kind: 'orders' | 'products' | 'counts') => Effect.Effect<typeof records>) =>
  browserNetwork(
    shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
    serveApi(
      Api,
      HttpApiBuilder.group(Api, 'records', (group) =>
        group.handle('execute', ({ payload: { view } }) => {
          if (view?.limit === 0) {
            return read(view.ordersLimit === 0 ? 'counts' : 'orders');
          }
          return read('products');
        }),
      ),
    ),
  );
const phases: string[] = [];
const Orders = () => {
  const { state } = useOrders(context.legalEntityId, firstOrdersPage(50), context, { warm: false });
  phases.push(state.kind);
  return createElement(
    'output',
    null,
    state.kind === 'ready' ? state.records.orders.map((row) => row.number).join(',') : state.kind,
  );
};
const Products = () => {
  const { state } = useProductPage(context.legalEntityId, firstProductPage(50), context);
  phases.push(state.status);
  return createElement(
    'output',
    null,
    state.status === 'ready' ? state.response.products.map((row) => row.name).join(',') : state.status,
  );
};
// The stores fork their expiry timers on the browser runtime, outside the test fiber.
const listRuntime = Effect.gen(function* listRuntime() {
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() =>
      ManagedRuntime.make(Layer.merge(Layer.effectContext(browserRuntime.contextEffect), TestClock.layer())),
    ),
    (owned) => owned.disposeEffect,
  );
  const fork = yield* Effect.acquireRelease(
    Effect.sync(() => rstest.spyOn(browserRuntime, 'runFork')),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
  fork.mockImplementation(runtime.runFork);
  return runtime;
});
const flushReact = Effect.promise(() => act(() => Promise.resolve()));
const returnToList = (kind: 'orders' | 'products', event?: Event) =>
  Effect.gen(function* reopenList() {
    const reads: string[] = [];
    let listRecords = Effect.succeed(records);
    yield* Layer.build(
      network((view) =>
        Effect.suspend(() => {
          reads.push(view);
          return view === kind ? listRecords : Effect.succeed(records);
        }),
      ),
    );
    const runtime = yield* listRuntime;
    yield* Effect.addFinalizer(() => Effect.sync(unmountAll));
    yield* pinTestDocument;
    const input = { legalEntityId: context.legalEntityId, scope: pageDataScopeKey(context, 'demo.merchandise') };
    const snapshot = () =>
      kind === 'orders'
        ? ordersPageData.snapshot({ ...input, query: firstOrdersPage(50) })
        : productListData.snapshot({ ...input, query: firstProductPage(50) });
    const row = kind === 'orders' ? 'ORD-1' : 'Cable';
    const mount = () => mountInRoute(createElement(kind === 'orders' ? Orders : Products), { settle: flushReact });
    yield* mount();
    yield* networkIdle;
    yield* flushReact;
    expect(text()).toBe(row);
    unmountAll();
    yield* networkIdle;
    reads.length = 0;
    phases.length = 0;
    yield* Effect.promise(() => runtime.runPromise(TestClock.adjust('19999 millis')));
    expect(snapshot().state).toBe('ready');
    if (event === undefined) {
      yield* Effect.promise(() => runtime.runPromise(TestClock.adjust('1 millis')));
    } else {
      window.dispatchEvent(event);
    }
    expect(snapshot().state).toBe('pending');
    yield* networkIdle;
    expect(reads).not.toContain(kind);

    // Hold the answer so a fast refresh cannot hide what the returning reader actually sees.
    const refresh = yield* Effect.acquireRelease(Deferred.make<typeof records>(), (gate) =>
      Deferred.succeed(gate, records),
    );
    listRecords = Deferred.await(refresh);
    yield* mount();
    yield* networkQuietExcept(1);
    expect(phases[0]).toBe(event === undefined ? 'ready' : 'loading');
    if (event === undefined) {
      expect(phases).not.toContain('loading');
      expect(text()).toBe(row);
    } else {
      expect(text()).toBe('loading');
    }
    yield* Deferred.succeed(refresh, records);
    yield* networkIdle;
    yield* flushReact;
    expect(reads.filter((read) => read === kind)).toHaveLength(1);
    expect(snapshot().state).toBe('ready');
    expect(text()).toBe(row);
  });
beforeEach(() => {
  ordersPageData.invalidate();
  orderCountsData.invalidate();
  orderDetailData.invalidate();
  productListData.invalidate();
  window.dispatchEvent(new Event(moduleWriteEvent));
  phases.length = 0;
});
it.live('returning to orders at the 20-second boundary immediately shows retained rows and refreshes once', () =>
  returnToList('orders'),
);
it.live('returning to products at the 20-second boundary immediately shows retained rows and refreshes once', () =>
  returnToList('products'),
);
it.live('a write while orders are closed prevents old rows on their first return render', () =>
  returnToList('orders', new Event(moduleWriteEvent)),
);
it.live('a write while products are closed prevents old rows on their first return render', () =>
  returnToList('products', new Event(moduleWriteEvent)),
);
it.live('a merchandise change while orders are closed prevents old rows on their first return render', () =>
  returnToList('orders', new CustomEvent(moduleChangeEvent, { detail: { apps: ['merchandise'] } })),
);
