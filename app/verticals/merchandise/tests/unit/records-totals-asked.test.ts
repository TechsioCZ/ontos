// @rstest-environment happy-dom
// Which totals each staff screen asks the records read for, against the real page stores and the owner's HTTP
// contract. The owner here answers exactly the asked ones, as the real one does.
import {
  browserNetwork,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema } from 'effect';
import { beforeEach, expect, it } from 'effect-rstest';
import { OrderSchema, ProductRecordSchema, RecordsApi, RecordsResponseSchema } from '../../shared/apis/records.ts';
import type { RecordsResponse, RecordsView } from '../../shared/apis/records.ts';
import { executeOrderListRecords, executeRecords } from '../../src/api/records-consumer.ts';
import { erpReportingOf } from '../../src/routes/[lang]/prodej/objednavky/order-erp-import.ts';
import {
  firstOrdersPage,
  orderCountsData,
  orderDetailData,
  ordersPageData,
} from '../../src/routes/[lang]/prodej/objednavky/orders-records.ts';
import {
  categoryChoicesData,
  firstProductPage,
  productDetailData,
  productListData,
} from '../../src/routes/[lang]/provoz/produkty/products-api.ts';

const legalEntityId = 'company-1';
const instant = '2026-10-15T10:00:00Z';
const order = Schema.decodeSync(OrderSchema)({
  createdAt: instant,
  id: 'order-1',
  lines: [
    {
      productId: 'product-1',
      productName: 'Cable',
      quantity: 1,
      sku: 'CABLE',
      taxClassificationCode: 'cz.vat.standard',
      taxRuleRevisionId: 'tax-rule-revision-standard-21',
      unitPriceMinor: 100,
      vatRate: 21,
    },
  ],
  number: 'ORD-1',
  partyId: 'party-1',
  status: 'NEW',
  totalMinor: 100,
  totalVatMinor: 21,
  updatedAt: instant,
});
const product = Schema.decodeSync(ProductRecordSchema)({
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
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
  updatedAt: instant,
});
const rows = Schema.decodeSync(RecordsResponseSchema)({
  actorPrincipalRef: {
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  canWrite: true,
  movements: [],
  orders: [],
  products: [],
  revision: 7,
});
const orderTotals = { erpReportedOrderCount: 3, indicators: { openOrderValueMinor: 500, orderCount: 8 } };
const productTotals = {
  indicators: { lowStockCount: 1, productCount: 9, stockValueMinor: 700 },
  symmyProductCount: 2,
};

/** The totals every records read named, in the order the reads arrived. */
const asked: RecordsView['totals'][] = [];
/** What the owner answers with beside its rows; a test may replace it to answer less than it was asked for. */
const owner = { totalsOf: (_view: RecordsView): Partial<RecordsResponse> => ({}) };
const askedTotals = ({ totals = [] }: RecordsView): Partial<RecordsResponse> => {
  const orders = totals.includes('companyOrders') ? orderTotals : undefined;
  const products = totals.includes('companyProducts') ? productTotals : undefined;
  const matchingOrders = totals.includes('matchingOrders') ? { totalOrders: 4 } : undefined;
  const matchingProducts = totals.includes('matchingProducts') ? { totalProducts: 6 } : undefined;
  return {
    ...orders,
    ...products,
    ...matchingOrders,
    ...matchingProducts,
    indicators: { ...orders?.indicators, ...products?.indicators },
  };
};

const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerRecordsApi,
    HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) =>
      group.handle('execute', ({ payload: { view = {} } }) =>
        Effect.sync(() => {
          asked.push(view.totals);
          return { ...rows, orders: [order], products: [product], ...owner.totalsOf(view) };
        }),
      ),
    ),
  ),
);

beforeEach(() => {
  asked.length = 0;
  owner.totalsOf = askedTotals;
});

it.live('the order list and the full order page ask for the order totals only', () =>
  Effect.gen(function* orderList() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const page = yield* ordersPageData.read({ legalEntityId, query: firstOrdersPage(1) });
    expect(asked).toEqual([['companyOrders', 'matchingOrders']]);
    expect(page.totalOrders).toBe(4);
    expect(page.indicators).toEqual(orderTotals.indicators);
    expect(erpReportingOf(page)).toBe(true);
  }),
);

it.live('the product list asks for the order and the product totals', () =>
  Effect.gen(function* productList() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const page = yield* productListData.read({ legalEntityId, query: firstProductPage(25) });
    expect(asked).toEqual([['companyOrders', 'companyProducts', 'matchingProducts']]);
    expect(page.totalProducts).toBe(6);
    expect(page.indicators).toEqual({ ...orderTotals.indicators, ...productTotals.indicators });
    expect(page.symmyProductCount).toBe(2);
  }),
);

it.live('the counts of cancelled and shipped orders ask only for the number of matching orders', () =>
  Effect.gen(function* orderCounts() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    expect(yield* orderCountsData.read(legalEntityId)).toEqual({ cancelled: 4, shipped: 4 });
    expect(asked).toEqual([['matchingOrders'], ['matchingOrders']]);
  }),
);

it.live('opening an order or a product and the category filter ask for no totals', () =>
  Effect.gen(function* detailReads() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* orderDetailData.read({ orderId: order.id, scope: 'scope-1' });
    yield* productDetailData.read({ legalEntityId, productId: product.id });
    yield* categoryChoicesData.read(legalEntityId);
    expect(asked.length).toBeGreaterThanOrEqual(5);
    expect(asked.every((groups) => groups?.length === 0)).toBe(true);
  }),
);

it.live('an answer without the totals a screen asked for fails instead of reading as zero', () =>
  Effect.gen(function* missingTotals() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    owner.totalsOf = () => ({ indicators: { openOrderValueMinor: 0, orderCount: 8 }, totalOrders: 8 });
    const failure = yield* executeOrderListRecords({ view: { limit: 0 } }, 'missing').pipe(Effect.flip);
    expect(Schema.isSchemaError(failure)).toBe(true);
  }),
);

it.live('a screen that reads without totals cannot show one', () =>
  Effect.gen(function* forgottenTotals() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const answer = yield* executeRecords({ view: { limit: 0 } }, 'forgotten');
    // @ts-expect-error The answer of a read that asked for no totals is not an answer with order totals.
    expect(erpReportingOf(answer)).toBe(false);
    expect(answer).not.toHaveProperty('erpReportedOrderCount');
  }),
);
