// @rstest-environment happy-dom
// The open order across a failed reload: the real `useOrderDetail`, strict stores and generated records client
// call the owner API and Shell gateway issuer served in process. A failed reload keeps the detail and its edit
// form mounted with the unsaved draft and reports the failure; a first read that fails or a denied one shows no order.
import {
  acted,
  passFakeTime,
  settle,
  settleOnFakeTimers,
  text,
  unmountAll,
  waitUntil,
} from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { pageDataPending, pageDataScopeKey } from '@app/shared-contracts/page-data';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { createElement, useEffect, useState, useSyncExternalStore } from 'react';
import {
  OrderSchema,
  RecordsApi,
  ProductRecordSchema,
  RecordsForbiddenProblemSchema,
  RecordsResponseSchema,
  RecordsUnavailableProblemSchema,
} from '../../shared/apis/records.ts';
import type { RecordsResponse } from '../../shared/apis/records.ts';
import {
  firstOrdersPage,
  orderDetailData,
  ordersPageData,
  useOrderDetail,
} from '../../src/routes/[lang]/prodej/objednavky/orders-records.ts';
import { mountInRoute } from '../support/module-ui.ts';

const context = { legalEntityId: 'company-1', principalId: 'principal-1', tenantId: 'tenant-1' };
const scope = pageDataScopeKey(context, 'demo.merchandise') ?? '';
const instant = '2026-10-15T10:00:00Z';
const orderOf = (note: string) =>
  Schema.encodeSync(OrderSchema)(
    Schema.decodeSync(OrderSchema)({
      createdAt: instant,
      id: 'order-1',
      lines: [
        { productId: 'product-1', productName: 'Cable', quantity: 2, sku: 'CABLE', unitPriceMinor: 100, vatRate: 21 },
      ],
      note,
      number: 'ORD-1',
      partyId: 'party-1',
      status: 'NEW',
      totalMinor: 200,
      totalVatMinor: 42,
      updatedAt: instant,
    }),
  );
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
  unit: 'ks',
  updatedAt: instant,
  vatRate: 21,
});
const recordsOf = (note: string, revision: number) =>
  Schema.decodeSync(RecordsResponseSchema)({
    actorPrincipalRef: {
      principalId: '20000000-0000-4000-8000-000000000002',
      tenantId: '20000000-0000-4000-8000-000000000001',
    },
    canWrite: true,
    indicators: { lowStockCount: 0, openOrderValueMinor: 200, orderCount: 1, productCount: 1, stockValueMinor: 1000 },
    movements: [],
    orders: [orderOf(note)],
    products: [],
    revision,
  });
const unavailable = Schema.decodeSync(RecordsUnavailableProblemSchema)({
  _tag: 'RecordsUnavailableProblem',
  detail: 'Try again',
  retryable: true,
  status: 503,
  title: 'Unavailable',
  type: 'urn:test:unavailable',
});
const denied = Schema.decodeSync(RecordsForbiddenProblemSchema)({
  _tag: 'RecordsForbiddenProblem',
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:denied',
});
const source = { legalEntityId: context.legalEntityId, query: firstOrdersPage(2), scope };

type RecordsProblem = typeof unavailable | typeof denied;
let readsById = 0;
let answer: Effect.Effect<RecordsResponse, RecordsProblem> = Effect.succeed(recordsOf('', 0));

const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const owner = HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) =>
  group.handle('execute', ({ payload: { view } }) =>
    Effect.suspend(() => {
      if (view?.orderId === 'order-1') {
        readsById += 1;
      }
      return answer;
    }).pipe(
      Effect.map((records) =>
        view?.productId !== undefined || view?.productIds !== undefined
          ? { ...records, orders: [], products: [product] }
          : records,
      ),
    ),
  ),
);
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(OwnerRecordsApi, owner),
);

const serve = (note: string, revision: number) => {
  answer = Effect.succeed(recordsOf(note, revision));
};
const refuse = (problem: RecordsProblem) => {
  answer = Effect.fail(problem);
};

/** What the detail showed on every render, how often the edit form mounted, and its typed draft. */
const shown: string[] = [];
let mounts = 0;
let typeDraft: ((text: string) => void) | null = null;

/** Stands for the edit form: it exists only while the detail is ready, and keeps its own unsaved draft. */
const EditForm = ({ note }: { readonly note: string }) => {
  const [draft, setDraft] = useState(note);
  useEffect(() => {
    mounts += 1;
    typeDraft = setDraft;
  }, []);
  return createElement('output', null, draft);
};

const OpenOrder = () => {
  useSyncExternalStore(
    (listener) => ordersPageData.subscribe(listener, source),
    () => ordersPageData.snapshot(source),
    () => pageDataPending,
  );
  const detail = useOrderDetail('order-1', 0, context, source);
  useEffect(() => {
    ordersPageData.ensure(source);
  }, []);
  shown.push(
    detail.status === 'ready'
      ? `ready:${detail.order.note ?? ''}:${detail.reloadFailure === undefined ? 'current' : 'failed'}`
      : detail.status,
  );
  return detail.status === 'ready' ? createElement(EditForm, { note: detail.order.note ?? '' }) : null;
};

const open = Effect.gen(function* openOrder() {
  yield* pinTestDocument;
  yield* mountInRoute(createElement(OpenOrder));
});

/** A write settles: the list and the detail read again. */
const reload = (settled = settle) =>
  acted(() => {
    ordersPageData.invalidate();
    orderDetailData.invalidate();
  }, settled);

beforeEach(() => {
  orderDetailData.invalidate();
  ordersPageData.invalidate();
  shown.length = 0;
  mounts = 0;
  typeDraft = null;
});

afterEach(() => {
  rstest.useRealTimers();
  unmountAll();
});

it.live('a failed reload keeps the order and its edit draft on screen and reports it; a retry clears it', () =>
  Effect.gen(function* failedReload() {
    yield* Layer.build(network);
    serve('před změnou', 7);
    yield* open;
    yield* waitUntil(() => shown.at(-1) === 'ready:před změnou:current');
    yield* acted(() => typeDraft?.('rozepsaná poznámka'));

    refuse(unavailable);
    const initialReads = readsById;
    shown.length = 0;
    rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    yield* reload(settleOnFakeTimers);
    yield* networkIdle;
    yield* passFakeTime('30 seconds', { between: networkIdle });
    // The gateway keeps retrying the 503; the detail gives up at its 20 s limit, which ends the reads in this window.
    expect(readsById - initialReads).toBe(6);
    rstest.useRealTimers();
    yield* waitUntil(() => shown.at(-1) === 'ready:před změnou:failed');
    yield* networkIdle;
    expect(shown.filter((state) => !state.startsWith('ready:'))).toEqual([]);
    expect(mounts).toBe(1);
    expect(text()).toBe('rozepsaná poznámka');

    serve('po změně', 8);
    yield* reload();
    yield* waitUntil(() => shown.at(-1) === 'ready:po změně:current');
    yield* networkIdle;
    expect(mounts).toBe(1);
    expect(text()).toBe('rozepsaná poznámka');
  }),
);

it.live('a denied reload drops the shown order at once', () =>
  Effect.gen(function* deniedReload() {
    yield* Layer.build(network);
    serve('před změnou', 7);
    yield* open;
    yield* waitUntil(() => shown.at(-1) === 'ready:před změnou:current');
    refuse(denied);
    yield* reload();
    yield* waitUntil(() => shown.at(-1) === 'error');
    yield* networkIdle;
    expect(text()).toBe('');
  }),
);
