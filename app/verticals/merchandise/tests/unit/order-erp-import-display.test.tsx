// @rstest-environment happy-dom
import { afterEach, expect, it } from 'effect-rstest';
import { text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { formatDateTime, formatMoney } from '@app/admin-ui';
import { pinTestDocument } from '@app/shared-contracts/testing/http-double';
import { DateTime, Duration, Effect, Schema } from 'effect';
import { ERP_IMPORT_OVERDUE_AFTER } from '../../shared/domain/erp-import-overdue.ts';
import { createElement } from 'react';
import { OrderSchema } from '../../shared/apis/records.ts';
import type { Order, StaffOrder } from '../../shared/apis/records.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';
import { orderAmountsOf } from '../../shared/domain/order-totals.ts';
import { OrderDetailDialog } from '../../src/routes/[lang]/prodej/objednavky/order-detail-dialog.tsx';
import { OrderErpImportBadge } from '../../src/routes/[lang]/prodej/objednavky/order-erp-import-badge.tsx';
import {
  erpWaitAge,
  erpWaitAgeText,
  orderErpImportFilters,
  orderErpOverdue,
  orderWaitsForErp,
} from '../../src/routes/[lang]/prodej/objednavky/order-erp-import.ts';
import { NO_COMPANY_VAT } from '../../src/routes/[lang]/provoz/produkty/product-tax-classification.ts';
import type { CustomerDirectory } from '../../src/routes/[lang]/prodej/objednavky/customers-directory.ts';

const czech = moduleText('cs');
const placed = '2026-03-02T09:00:00Z';
const firstRefused = '2026-03-02T09:15:00Z';
const reason = 'Množství 3 ks není násobkem nedělitelného množství 10 ks';
const orderOf = (fields: Partial<typeof OrderSchema.Encoded>): Order =>
  Schema.decodeSync(OrderSchema)({
    channel: 'STOREFRONT',
    contact: { email: 'buyer@example.com', name: 'Buyer' },
    createdAt: placed,
    id: 'order-1',
    lines: [{ productId: 'p', productName: 'Vrut', quantity: 3, sku: 'VRUT-1', unitPriceMinor: 109, vatRate: 21 }],
    number: 'OBJ-2026-0001',
    partyId: 'storefront-guest',
    status: 'NEW',
    totalMinor: 456,
    totalVatMinor: 79,
    updatedAt: placed,
    ...fields,
  });
const waiting = orderOf({});
const rejected = orderOf({
  erpImport: { _tag: 'Rejected', reason, rejectedSince: firstRefused },
});
const imported = orderOf({ erpImport: { _tag: 'Imported', documentNumber: 'OPP-47/2025', reportedAt: firstRefused } });
const cancelled = orderOf({ status: 'CANCELLED' });
const customers: CustomerDirectory = {
  active: [],
  entries: [],
  nameOf: () => null,
  reload: () => {},
  status: 'ready',
};

afterEach(unmountAll);

const badgeText = (order: StaffOrder, erpReporting: boolean) =>
  Effect.gen(function* render() {
    unmountAll();
    yield* mountInRoute(createElement(OrderErpImportBadge, { erpReporting, order }), { url: '/cs/prodej/objednavky' });
    return text();
  });

const placedAt = DateTime.makeUnsafe(placed);
const after = (duration: Duration.Input) => DateTime.addDuration(placedAt, duration);

it('a waiting order ages from when it was placed and is overdue only past the shared limit', () => {
  expect(erpWaitAgeText(erpWaitAge(waiting, after('45 minutes')))).toBe('45 min');
  expect(erpWaitAgeText(erpWaitAge(waiting, after('135 minutes')))).toBe('2 h 15 min');
  expect(erpWaitAgeText(erpWaitAge(waiting, after('76 hours')))).toBe('3 d 4 h');
  expect(erpWaitAgeText(erpWaitAge(waiting, DateTime.subtractDuration(placedAt, '1 minute')))).toBe('0 min');
  expect(orderErpOverdue(waiting, true, after(ERP_IMPORT_OVERDUE_AFTER))).toBe(false);
  expect(orderErpOverdue(waiting, true, after(Duration.sum(ERP_IMPORT_OVERDUE_AFTER, Duration.minutes(1))))).toBe(true);
  expect(orderErpOverdue(waiting, false, after('3 days'))).toBe(false);
  expect(orderErpOverdue(rejected, true, after('3 days'))).toBe(false);
  expect(orderErpOverdue(imported, true, after('3 days'))).toBe(false);
  expect(orderWaitsForErp(cancelled, true)).toBe(false);
  expect(orderErpOverdue(cancelled, true, after('3 days'))).toBe(false);
});

it('the ERP clock for cards starts only when Comgate confirms payment, never at checkout', () => {
  const card = {
    label: 'Kartou',
    method: 'ONLINE_GATEWAY',
    priceMinor: 0,
    provider: 'COMGATE',
    providerRef: 'CG-1',
  } as const;
  const pending = orderOf({ payment: { ...card, status: 'PENDING' } });
  expect(orderWaitsForErp(pending, true)).toBe(false);
  expect(orderErpOverdue(pending, true, after('3 days'))).toBe(false);
  const paid = orderOf({ payment: { ...card, status: 'PAID', updatedAt: firstRefused } });
  expect(orderWaitsForErp(paid, true)).toBe(true);
  expect(erpWaitAgeText(erpWaitAge(paid, after('45 minutes')))).toBe('30 min');
  expect(orderErpOverdue(paid, true, after('45 minutes'))).toBe(false);
  expect(orderErpOverdue(paid, true, after('46 minutes'))).toBe(true);
});

it('the ERP filter offers every records view value with a Czech label', () => {
  expect(orderErpImportFilters).toEqual(['WAITING', 'OVERDUE', 'REJECTED', 'IMPORTED']);
  expect(
    orderErpImportFilters.map((value) => czech(`merchandise.pages.orders.filters.erpImportValues.${value}`)),
  ).toEqual(['Čeká na ERP', 'Čeká déle než 30 min', 'Odmítnuto ERP', 'V ERP']);
});

const waitingBadge = czech('merchandise.pages.orders.erpImport.waiting');

it.live(
  'the order list shows the ERP state only once the company reports imports, and never for a cancelled order',
  () =>
    Effect.gen(function* list() {
      yield* pinTestDocument;
      expect(yield* badgeText(waiting, false)).not.toContain(waitingBadge);
      // Placed long ago: the badge names the wait with its age.
      expect(yield* badgeText(waiting, true)).toContain(`${waitingBadge} · `);
      expect(yield* badgeText(imported, true)).toContain(
        czech('merchandise.pages.orders.erpImport.imported', { documentNumber: 'OPP-47/2025' }),
      );
      expect(yield* badgeText(rejected, true)).toContain(czech('merchandise.pages.orders.erpImport.rejected'));
      expect(yield* badgeText(cancelled, true)).not.toContain(waitingBadge);
    }),
);

const detailText = (order: StaffOrder, erpReporting: boolean) =>
  Effect.gen(function* render() {
    unmountAll();
    yield* mountInRoute(
      createElement(OrderDetailDialog, {
        busy: false,
        canWrite: false,
        currentPrincipalId: 'principal-1',
        customers,
        detail: { movesStock: false, order, products: [], revision: 7, status: 'ready', vat: NO_COMPANY_VAT },
        erpReporting,
        onClose: () => {},
        onEdited: () => {},
        onStatus: () => {},
        revision: 7,
      }),
      { url: '/cs/prodej/objednavky' },
    );
    yield* waitUntil(() => text().includes('OBJ-2026-0001'));
    return text();
  });

it.live('the order detail names the ERP document, or the refusal with its reason and since when', () =>
  Effect.gen(function* detail() {
    yield* pinTestDocument;
    const refusedText = yield* detailText(rejected, true);
    expect(refusedText).toContain(czech('merchandise.pages.orders.detail.erpImport'));
    expect(refusedText).toContain(
      czech('merchandise.pages.orders.erpImport.rejectedDetail', {
        reason,
        rejectedSince: formatDateTime(firstRefused),
      }),
    );
    expect(yield* detailText(imported, true)).toContain(
      czech('merchandise.pages.orders.erpImport.importedDetail', {
        documentNumber: 'OPP-47/2025',
        reportedAt: formatDateTime(firstRefused),
      }),
    );
    // Placed in March: the wait is past the limit, so the detail says since when and that it is overdue.
    expect(yield* detailText(waiting, true)).toContain(
      czech('merchandise.pages.orders.erpImport.overdueDetail', {
        age: '',
        waitingSince: formatDateTime(placed),
      }).split(' (')[0],
    );
    expect(yield* detailText(waiting, false)).not.toContain(czech('merchandise.pages.orders.detail.erpImport'));
  }),
);

it.live('an order of a company not approved for the ERP says so instead of waiting', () =>
  Effect.gen(function* notApproved() {
    yield* pinTestDocument;
    const blocked: StaffOrder = { ...waiting, erpExportBlocked: true };
    expect(orderWaitsForErp(blocked, true)).toBe(false);
    expect(orderErpOverdue(blocked, true, after('3 days'))).toBe(false);
    const badge = yield* badgeText(blocked, true);
    expect(badge).toContain(czech('merchandise.pages.orders.erpImport.notApproved'));
    expect(badge).not.toContain(waitingBadge);
    expect(yield* detailText(blocked, true)).toContain(czech('merchandise.pages.orders.erpImport.notApprovedDetail'));
    // What the ERP already holds stays named by its document.
    expect(yield* badgeText({ ...imported, erpExportBlocked: true }, true)).toContain('OPP-47/2025');
  }),
);

const reported = orderOf({
  erpImport: { _tag: 'Imported', documentNumber: 'OPP-47/2025', reportedAt: firstRefused },
  erpState: {
    abraStatus: 'Expedováno',
    documents: [
      {
        file: {
          byteSize: 48,
          contentSha256: 'a'.repeat(64),
          filename: 'FV-12-2026.pdf',
          mediaAssetId: '00000000-0000-4000-8000-0000000000f1',
        },
        kind: 'INVOICE',
        number: 'FV-12/2026',
        paidMinor: 456,
        totalMinor: 456,
      },
      { kind: 'DELIVERY_NOTE', number: 'DL-3/2026' },
    ],
    erpDocumentId: '1A00000101',
    observedAt: '2026-03-03T08:00:00Z',
    shipments: [{ carrier: 'PPL', trackingNumber: '40512345678', trackingUrl: 'https://www.ppl.cz/vyhledat?x=1' }],
    status: 'SHIPPED',
  },
  status: 'SHIPPED',
});

it.live('the order detail shows what the ERP reported: its state, documents and parcels', () =>
  Effect.gen(function* detail() {
    yield* pinTestDocument;
    const shown = yield* detailText(reported, true);
    expect(shown).toContain(
      czech('merchandise.pages.orders.detail.erpStateValue', {
        observedAt: formatDateTime('2026-03-03T08:00:00Z'),
        status: 'Expedováno',
      }),
    );
    expect(shown).toContain(`${czech('merchandise.pages.orders.detail.erpDocumentKind.INVOICE')} FV-12/2026`);
    // Only a document whose PDF the ERP delivered offers its download.
    const download = czech('merchandise.pages.orders.detail.erpDocumentDownload', { filename: 'FV-12-2026.pdf' });
    expect(shown.split(download)).toHaveLength(2);
    expect(shown).toContain('40512345678');
    expect(shown).toContain(czech('merchandise.pages.orders.detail.shipmentTrack'));
  }),
);

it.live('a net-first order recaps goods and shipping nets and the VAT of each rate, as the ERP document does', () =>
  Effect.gen(function* recap() {
    yield* pinTestDocument;
    const priced = {
      lines: [
        { quantity: 2003, unitPriceMinor: 100, vatRate: 21 },
        { quantity: 105, unitPriceMinor: 200, vatRate: 21 },
      ],
      shipping: { priceMinor: 12_900, vatRate: 21 },
    };
    const amounts = orderAmountsOf(priced);
    const order = orderOf({
      lines: [
        { productId: 'p1', productName: 'Vrut', quantity: 2003, sku: 'VRUT-1', unitPriceMinor: 100, vatRate: 21 },
        { productId: 'p2', productName: 'Hmoždinka', quantity: 105, sku: 'HMOZ-1', unitPriceMinor: 200, vatRate: 21 },
      ],
      pricesIncludeVat: false,
      shipping: { label: 'PPL', method: 'PPL', priceMinor: 12_900, vatRate: 21 },
      totalMinor: amounts.totalMinor,
      totalVatMinor: amounts.vatMinor,
    });
    const shown = yield* detailText(order, false);
    expect(shown).toContain(czech('merchandise.pages.orders.detail.goodsNet'));
    expect(shown).toContain(formatMoney(221_300, 'CZK'));
    expect(shown).toContain(czech('merchandise.pages.orders.detail.shippingNet'));
    expect(shown).toContain(formatMoney(10_661, 'CZK'));
    expect(shown).toContain(czech('merchandise.pages.orders.detail.vatRateBase', { rate: 21 }));
    expect(shown).toContain(czech('merchandise.pages.orders.detail.vatRateAmount', { rate: 21 }));
    expect(shown).toContain(formatMoney(amounts.vatMinor, 'CZK'));
    expect(shown).toContain(formatMoney(amounts.totalMinor, 'CZK'));
  }),
);

const refusedLine = {
  code: 'QUANTITY_NOT_MULTIPLE',
  detail: 'objednáno 3 ks, prodává se jen po 10 ks',
  orderedQuantity: '3',
  requiredMultiple: '10',
  sku: 'VRUT-1',
} as const;
const refusedWithLines = orderOf({
  erpImport: { _tag: 'Rejected', lines: [refusedLine], reason, rejectedSince: firstRefused },
});

it.live('a refused order highlights the refused line with its reason and what staff can do next', () =>
  Effect.gen(function* refusedLines() {
    yield* pinTestDocument;
    const shown = yield* detailText(refusedWithLines, true);
    const refusedRow = document.querySelector('[data-erp-refused="QUANTITY_NOT_MULTIPLE"]');
    expect(refusedRow?.className).toContain('bg-danger-light');
    expect(refusedRow?.textContent).toContain(
      `${czech('merchandise.pages.orders.erpImport.lineCodes.quantityNotMultiple')}: ${refusedLine.detail}`,
    );
    expect(shown).toContain(czech('merchandise.pages.orders.erpImport.hintQuantity', { multiple: '10 ks' }));
    // A refusal without lines shows the reason only: no line is highlighted and no line hint appears.
    const withoutLines = yield* detailText(rejected, true);
    expect(withoutLines).toContain(
      czech('merchandise.pages.orders.erpImport.rejectedDetail', {
        reason,
        rejectedSince: formatDateTime(firstRefused),
      }),
    );
    expect(document.querySelector('[data-erp-refused]')).toBeNull();
    expect(withoutLines).not.toContain(czech('merchandise.pages.orders.erpImport.hintGeneric'));
  }),
);
