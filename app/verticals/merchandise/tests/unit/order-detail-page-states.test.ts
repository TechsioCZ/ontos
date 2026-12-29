// @rstest-environment happy-dom
// The full order page in its states, against the real stores, the owner records HTTP contract and the Shell gateway
// served in process. The detail reads only its own order. A read that is refused shows the error with its retry, and
// a read that stalls past the limit shows the same error once the limit passes.
import {
  acted,
  buttons,
  passFakeTime,
  settleOnFakeTimers,
  text,
  unmountAll,
  waitUntil,
  waitUntilOnFakeTimers,
} from '@app/admin-ui/testing/module-ui';
import { partyRegistryApi } from '@app/party-registry/api';
import {
  browserNetwork,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApi, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { createElement } from 'react';
import {
  OrderSchema,
  ProductRecordSchema,
  RecordsApi,
  RecordsForbiddenProblemSchema,
  RecordsResponseSchema,
} from '../../shared/apis/records.ts';
import type { RecordsRequest } from '../../shared/apis/records.ts';
import { OrderDetailPage } from '../../src/routes/[lang]/prodej/objednavky/order-detail-page.tsx';
import { orderDetailData, ordersPageData } from '../../src/routes/[lang]/prodej/objednavky/orders-records.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const instant = '2026-10-15T10:00:00Z';
const order = Schema.encodeSync(OrderSchema)(
  Schema.decodeSync(OrderSchema)({
    createdAt: instant,
    id: 'order-1',
    lines: [
      { productId: 'product-1', productName: 'Cable', quantity: 2, sku: 'CABLE', unitPriceMinor: 100, vatRate: 21 },
    ],
    number: 'ORD-1',
    partyId: 'party-1',
    status: 'NEW',
    totalMinor: 200,
    totalVatMinor: 42,
    updatedAt: instant,
  }),
);
const product = Schema.encodeSync(ProductRecordSchema)(
  Schema.decodeSync(ProductRecordSchema)({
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
    stockOnHand: 10,
    stockValueMinor: 1000,
    unit: 'ks',
    updatedAt: instant,
    vatRate: 21,
  }),
);
const responseOf = (rows: { readonly orders?: (typeof order)[]; readonly products?: (typeof product)[] }) =>
  Schema.decodeSync(RecordsResponseSchema)({
    actorPrincipalRef: {
      principalId: '20000000-0000-4000-8000-000000000002',
      tenantId: '20000000-0000-4000-8000-000000000001',
    },
    canEditOrders: true,
    canWrite: true,
    indicators: { lowStockCount: 0, openOrderValueMinor: 200, orderCount: 1, productCount: 1, stockValueMinor: 0 },
    movements: [],
    orders: rows.orders ?? [],
    products: rows.products ?? [],
    revision: 7,
    taxRates: [],
    totalOrders: 1,
  });
const refused = Schema.decodeSync(RecordsForbiddenProblemSchema)({
  _tag: 'RecordsForbiddenProblem',
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:denied',
});

/** Every owner records request as it arrived. */
const reads: RecordsRequest[] = [];
/** While set, the order-by-id read is refused. */
let refusing = false;
/** While set, the order-by-id read never answers, as under load. */
let stalled = false;

const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const CustomersApi = HttpApi.make('CustomerListApi')
  .add(partyRegistryApi.groups.customerList)
  .prefix('/party-registry-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api', 'party-registry': '/party-registry-api' }).application,
  serveApi(
    OwnerRecordsApi,
    HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          reads.push(payload);
          const { view } = payload;
          if (view?.orderId !== undefined && refusing) {
            return Effect.fail(refused);
          }
          if (view?.orderId !== undefined && stalled) {
            return Effect.never;
          }
          if (view?.productIds !== undefined || view?.productId !== undefined) {
            return Effect.succeed(responseOf({ products: [product] }));
          }
          return Effect.succeed(responseOf({ orders: [order] }));
        }),
      ),
    ),
  ),
  serveApi(
    CustomersApi,
    HttpApiBuilder.group(CustomersApi, 'customerList', (group) =>
      group.handle('execute', () => Effect.succeed({ items: [] })),
    ),
  ),
);

const czech = moduleText('cs');
const titleText = czech('merchandise.pages.orders.detail.title', { number: 'ORD-1' });
const loadingText = czech('merchandise.pages.orders.detail.loading');
const failedText = czech('merchandise.pages.orders.detail.failed');
const retryLabel = czech('merchandise.pages.orders.states.retry');

const OpenOrderPage = () =>
  createElement(OrderDetailPage, {
    context: { legalEntityId: 'company-1', principalId: 'principal-1', tenantId: 'tenant-1' },
    legalEntityId: 'company-1',
    orderId: 'order-1',
  });

const orderIdReads = () => reads.filter((read) => read.view?.orderId === 'order-1').length;

beforeEach(() => {
  reads.length = 0;
  refusing = false;
  stalled = false;
  orderDetailData.invalidate();
  ordersPageData.invalidate();
});

afterEach(() => {
  rstest.useRealTimers();
  unmountAll();
});

it.live('a stalled order shows loading and asks the server for that one order only', () =>
  Effect.gen(function* loading() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    stalled = true;
    yield* mountInRoute(createElement(OpenOrderPage), { url: '/cs/prodej/objednavky?orderId=order-1' });
    yield* waitUntil(() => text().includes(loadingText));
    expect(orderIdReads()).toBe(1);
    // The page's own list read takes one row (its permissions); nothing reads the whole orders list.
    expect(reads.filter((read) => (read.view?.ordersLimit ?? 0) > 1)).toEqual([]);
  }),
);

it.live('a loaded order shows its number, with no loading text', () =>
  Effect.gen(function* loaded() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountInRoute(createElement(OpenOrderPage), { url: '/cs/prodej/objednavky?orderId=order-1' });
    yield* waitUntil(() => text().includes(titleText));
    expect(text()).not.toContain(loadingText);
    expect(text()).not.toContain(failedText);
  }),
);

it.live('a refused order shows the error with its retry, and the retry loads the order', () =>
  Effect.gen(function* refusedThenRetry() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    refusing = true;
    yield* mountInRoute(createElement(OpenOrderPage), { url: '/cs/prodej/objednavky?orderId=order-1' });
    yield* waitUntil(() => text().includes(failedText));
    expect(buttons(retryLabel)).toHaveLength(1);

    refusing = false;
    yield* acted(() => buttons(retryLabel)[0]?.click());
    yield* waitUntil(() => text().includes(titleText));
    expect(text()).not.toContain(failedText);
  }),
);

it.live('a read stalled past the limit shows the error with its retry, and the retry loads the order', () =>
  Effect.gen(function* stalledThenRetry() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    refusing = true;
    yield* mountInRoute(createElement(OpenOrderPage), { url: '/cs/prodej/objednavky?orderId=order-1' });
    yield* waitUntil(() => text().includes(failedText));
    refusing = false;

    // The retry starts a read that never answers; its 20 s limit runs on fake time.
    stalled = true;
    rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    yield* acted(() => buttons(retryLabel)[0]?.click(), settleOnFakeTimers);
    yield* waitUntilOnFakeTimers(() => text().includes(loadingText));
    yield* passFakeTime('25 seconds', { between: settleOnFakeTimers });
    rstest.useRealTimers();
    yield* waitUntil(() => text().includes(failedText));
    expect(buttons(retryLabel)).toHaveLength(1);

    stalled = false;
    yield* acted(() => buttons(retryLabel)[0]?.click());
    yield* waitUntil(() => text().includes(titleText));
    expect(text()).not.toContain(failedText);
  }),
);
