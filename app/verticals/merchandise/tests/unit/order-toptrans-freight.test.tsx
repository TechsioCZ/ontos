// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { formatMoney } from '@app/admin-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Array as EffectArray, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import {
  manageCatalogActionProblem,
  manageCatalogActionSchemaErrorLive,
  mapManageCatalogActionProblem,
} from '../../api/manage-catalog-action-problems.ts';
import { ManageCatalogPayloadSchema, ManageCatalogResultSchema } from '../../shared/actions/manage-catalog.ts';
import { ManageCatalogActionApi } from '../../shared/apis/manage-catalog-action.ts';
import { OrderSchema, RecordsApi, RecordsResponseSchema } from '../../shared/apis/records.ts';
import type { Order } from '../../shared/apis/records.ts';
import { OrderDetailDialog } from '../../src/routes/[lang]/prodej/objednavky/order-detail-dialog.tsx';
import { draftOf, editCommandOf } from '../../src/routes/[lang]/prodej/objednavky/order-edit-draft.ts';
import { orderWaitsForErp } from '../../src/routes/[lang]/prodej/objednavky/order-erp-import.ts';
import { commonOrderTransitions } from '../../src/routes/[lang]/prodej/objednavky/orders-model.ts';
import { NO_COMPANY_VAT } from '../../src/routes/[lang]/provoz/produkty/product-tax-classification.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { mountInRoute } from '../support/module-ui.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const placed = '2026-12-23T09:00:00.000Z';
const actor = { principalId: '20000000-0000-4000-8000-000000000002', tenantId: '20000000-0000-4000-8000-000000000001' };
const pending = Schema.decodeSync(OrderSchema)({
  channel: 'STOREFRONT',
  createdAt: placed,
  id: 'freight-test',
  lines: [
    {
      // The rounded unit price alone would overstate the order's net by 300 haléřů.
      dealerDiscount: { baseNetMinor: 333, bps: 1000 },
      productId: 'p',
      productName: 'Vrut',
      quantity: 1000,
      sku: 'VRUT',
      unitPriceMinor: 300,
      vatRate: 21,
    },
  ],
  number: 'TEST-001',
  partyId: 'storefront-guest',
  payment: { label: 'Dobírka', method: 'CASH_ON_DELIVERY', priceMinor: 0 },
  pricesIncludeVat: false,
  shipping: {
    fromMinor: 24_000,
    label: 'TOPTRANS',
    method: 'TOPTRANS',
    priceMinor: 0,
    requiresReview: true,
    vatRate: 21,
  },
  shipTogether: true,
  status: 'NEW',
  totalMinor: 362_637,
  totalVatMinor: 62_937,
  updatedAt: placed,
});

afterEach(unmountAll);

it('keeps pending freight out of note edits, workflow and ERP, without blocking cancellations or ordinary free shipping', () => {
  const base = draftOf(pending);
  expect(base.shippingPriceText).toBe('');
  const edit = (price: string, agreed: boolean) =>
    editCommandOf(pending, pending.updatedAt, { ...base, shippingAgreed: agreed, shippingPriceText: price }, base);
  for (const price of ['', '0', '-1', '0,001', 'text']) {
    expect(edit(price, true)).toBeNull();
  }
  expect(edit('360', false)).toBeNull();
  expect(edit('360,50', true)?.shipping).toEqual({ method: 'TOPTRANS', priceMinor: 36_050 });
  const note = editCommandOf(pending, pending.updatedAt, { ...base, note: 'Termín' }, base);
  expect(note?.shipping).toBeUndefined();
  expect(note).toMatchObject({
    expectedUpdatedAt: pending.updatedAt,
    id: pending.id,
    note: 'Termín',
  });
  const free = { ...pending, shipping: { label: 'PPL', method: 'PPL', priceMinor: 0, vatRate: 21 } } as const;
  expect(draftOf(free).shippingPriceText).toBe('0,00');
  expect(commonOrderTransitions([free])).toEqual(['CONFIRMED', 'CANCELLED']);
  expect(commonOrderTransitions([pending, free])).toEqual(['CANCELLED']);
  expect(commonOrderTransitions([{ ...pending, status: 'PACKING' }])).toEqual(['CANCELLED']);
  expect(commonOrderTransitions([{ ...pending, status: 'CANCELLED' }])).toEqual([]);
  expect(orderWaitsForErp(pending, true)).toBe(false);
  expect(orderWaitsForErp(free, true)).toBe(true);
});

const mount = (order: Order, canEditOrders: boolean) =>
  mountInRoute(
    <OrderDetailDialog
      busy={false}
      canEditOrders={canEditOrders}
      canWrite
      currentPrincipalId={actor.principalId}
      customers={{ active: [], entries: [], nameOf: () => null, reload: () => {}, status: 'ready' }}
      detail={{ movesStock: false, order, products: [], revision: 7, status: 'ready', vat: NO_COMPANY_VAT }}
      erpReporting
      onClose={() => {}}
      onEdited={() => {}}
      onStatus={() => {}}
      revision={7}
    />,
    { path: 'prodej/objednavky', url: '/cs/prodej/objednavky' },
  );

const button = (label: string) => Option.getOrThrow(Option.fromUndefinedOr(buttons(label)[0]));
const field = (selector: string) =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(selector)));
const typePrice = (price: string) =>
  acted(() => {
    const input = field('input[name="shippingPrice"]');
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, price);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });

const actions = ManageCatalogActionApi.prefix('/merchandise-api');
const records = RecordsApi.prefix('/merchandise-api');

it.live(
  'DOP-14/15: staff explicitly agree the full TOPTRANS charge and read one versioned freight edit back from the owner',
  () => {
    let order = pending;
    const writes: (typeof ManageCatalogPayloadSchema.Encoded)[] = [];
    const network = browserNetwork(
      shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
      serveApi(
        actions,
        HttpApiBuilder.group(actions, 'manageCatalogAction', (group) =>
          group.handle('execute', ({ payload }) =>
            Effect.gen(function* apply() {
              writes.push(payload);
              const change = yield* evolveMerchandiseState(
                { movements: [], orders: [order], products: [] },
                (yield* Schema.decodeEffect(ManageCatalogPayloadSchema)(payload).pipe(
                  Effect.mapError(manageCatalogActionProblem.invalid),
                )).command,
                {
                  actor,
                  akrosStorefront: true,
                  now: DateTime.makeUnsafe('2026-12-23T10:00:00Z'),
                  resourceId: 'edit',
                  tax: TEST_TAX,
                },
              ).pipe(Effect.mapError(mapManageCatalogActionProblem));
              order = EffectArray.getUnsafe(change.state.orders, 0);
              return yield* Schema.decodeEffect(ManageCatalogResultSchema)({ entityIds: [order.id], revision: 8 }).pipe(
                Effect.mapError(manageCatalogActionProblem.internal),
              );
            }),
          ),
        ).pipe(Layer.provide(manageCatalogActionSchemaErrorLive)),
      ),
      serveApi(
        records,
        HttpApiBuilder.group(records, 'records', (group) =>
          group.handle('execute', () =>
            Effect.gen(function* readFreight() {
              return yield* Schema.decodeEffect(RecordsResponseSchema)({
                actorPrincipalRef: actor,
                canEditOrders: true,
                canWrite: true,
                erpReportedOrderCount: 1,
                indicators: {
                  lowStockCount: 0,
                  openOrderValueMinor: order.totalMinor,
                  orderCount: 1,
                  productCount: 1,
                  stockValueMinor: 0,
                },
                movements: [],
                orders: [yield* Schema.encodeEffect(OrderSchema)(order)],
                products: [],
                revision: 8,
                symmyProductCount: 0,
              });
            }).pipe(Effect.orDie),
          ),
        ),
      ),
    );
    return Effect.gen(function* confirm() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mount(order, false);
      yield* waitUntil(() => text().includes('TEST-001'));
      expect(text()).toContain(`od ${formatMoney(24_000)}`);
      expect(text()).toContain('Mezisoučet s DPH bez dopravy');
      expect(text()).not.toContain(`· ${formatMoney(0)}`);
      expect(text()).not.toContain('Čeká na ERP');
      expect(buttons('Upravit objednávku')).toHaveLength(0);
      expect(buttons('Začít zpracovávat')).toHaveLength(0);
      expect(buttons('Stornovat')).toHaveLength(1);
      unmountAll();
      yield* mount(order, true);
      yield* waitUntil(() => buttons('Upravit objednávku').length > 0);
      yield* acted(() => button('Upravit objednávku').click());
      yield* waitUntil(() => document.querySelector('input[name="shippingPrice"]') !== null);
      expect(field('input[name="shippingPrice"]').value).toBe('');
      expect(text()).toContain(`od ${formatMoney(24_000)}`);
      expect(text()).not.toContain(formatMoney(59_000));
      expect(button('Uložit').disabled).toBe(true);
      yield* typePrice('0');
      expect(button('Uložit').disabled).toBe(true);
      yield* typePrice('360');
      const confirmLabel = 'Potvrdit dopravné a uložit';
      expect(button(confirmLabel).disabled).toBe(true);
      expect(text()).toContain(formatMoney(398_637));
      expect(writes).toHaveLength(0);
      yield* acted(() => field('input[type="checkbox"]').click());
      expect(button(confirmLabel).disabled).toBe(false);
      yield* acted(() => button(confirmLabel).click());
      yield* waitUntil(() => text().includes('Uloženo'));
      yield* networkIdle;
      expect(writes).toEqual([
        {
          command: {
            _tag: 'EditOrder',
            expectedUpdatedAt: placed,
            id: pending.id,
            shipping: { method: 'TOPTRANS', priceMinor: 36_000 },
          },
          expectedRevision: 7,
        },
      ]);
      expect(order.lines).toEqual(pending.lines);
      expect(order.payment).toEqual(pending.payment);
      expect(order.shipping?.fromMinor).toBeUndefined();
      expect(order.shipping?.priceMinor).toBe(36_000);
      expect(order.totalMinor).toBe(398_637);
      expect(text()).toContain(formatMoney(order.totalMinor));
      expect(text()).not.toContain('Předběžná cena');
      expect(orderWaitsForErp(order, true)).toBe(true);
      unmountAll();
      yield* mount(order, true);
      yield* waitUntil(() => buttons('Začít zpracovávat').length > 0);
      expect(text()).toContain(formatMoney(36_000));
      expect(text()).toContain(formatMoney(398_637));
      expect(text()).not.toContain('Mezisoučet s DPH bez dopravy');
    });
  },
);
