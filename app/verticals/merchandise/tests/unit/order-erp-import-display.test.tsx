// @rstest-environment happy-dom
import { afterEach, expect, it } from 'effect-rstest';
import { text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { formatDateTime } from '@app/admin-ui';
import { pinTestDocument } from '@app/shared-contracts/testing/http-double';
import { Effect, Schema } from 'effect';
import { createElement } from 'react';
import { OrderSchema } from '../../shared/apis/records.ts';
import type { Order } from '../../shared/apis/records.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';
import { OrderDetailDialog } from '../../src/routes/[lang]/prodej/objednavky/order-detail-dialog.tsx';
import { OrderErpImportBadge } from '../../src/routes/[lang]/prodej/objednavky/order-erp-import-badge.tsx';
import { NO_COMPANY_VAT } from '../../src/routes/[lang]/provoz/produkty/product-tax-classification.ts';
import type { CustomerDirectory } from '../../src/routes/[lang]/prodej/objednavky/customers-directory.ts';

const czech = moduleText('cs');
const placed = '2026-12-17T12:17:52Z';
const firstRefused = '2026-12-17T12:30:57Z';
const lastRefused = '2026-12-17T12:45:57Z';
const reason = 'Množství 3 ks není násobkem nedělitelného množství 10 ks';
const orderOf = (fields: Partial<typeof OrderSchema.Encoded>): Order =>
  Schema.decodeSync(OrderSchema)({
    channel: 'STOREFRONT',
    contact: { email: 'akros-e2e@example.com', name: 'AKROS E2E' },
    createdAt: placed,
    id: 'order-1',
    lines: [
      { productId: 'p', productName: 'Vrut', quantity: 3, sku: '10799100060012', unitPriceMinor: 109, vatRate: 21 },
    ],
    number: 'OBJ-2026-0060',
    partyId: 'storefront-guest',
    status: 'NEW',
    totalMinor: 456,
    totalVatMinor: 79,
    updatedAt: placed,
    ...fields,
  });
const waiting = orderOf({});
const rejected = orderOf({
  erpImport: { _tag: 'Rejected', reason, rejectedSince: firstRefused, reportedAt: lastRefused },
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

const badgeText = (order: Order, erpReporting: boolean) =>
  Effect.gen(function* render() {
    unmountAll();
    yield* mountInRoute(createElement(OrderErpImportBadge, { erpReporting, order }), { url: '/cs/prodej/objednavky' });
    return text();
  });

it.live(
  'the order list shows the ERP state only once the company reports imports, and never for a cancelled order',
  () =>
    Effect.gen(function* list() {
      yield* pinTestDocument;
      expect(yield* badgeText(waiting, false)).not.toContain(czech('merchandise.pages.orders.erpImport.waiting'));
      expect(yield* badgeText(waiting, true)).toContain(czech('merchandise.pages.orders.erpImport.waiting'));
      expect(yield* badgeText(imported, true)).toContain(
        czech('merchandise.pages.orders.erpImport.imported', { documentNumber: 'OPP-47/2025' }),
      );
      expect(yield* badgeText(rejected, true)).toContain(czech('merchandise.pages.orders.erpImport.rejected'));
      expect(yield* badgeText(cancelled, true)).not.toContain(czech('merchandise.pages.orders.erpImport.waiting'));
    }),
);

const detailText = (order: Order, erpReporting: boolean) =>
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
    yield* waitUntil(() => text().includes('OBJ-2026-0060'));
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
        reportedAt: formatDateTime(lastRefused),
      }),
    );
    expect(yield* detailText(imported, true)).toContain(
      czech('merchandise.pages.orders.erpImport.importedDetail', {
        documentNumber: 'OPP-47/2025',
        reportedAt: formatDateTime(firstRefused),
      }),
    );
    expect(yield* detailText(waiting, true)).toContain(czech('merchandise.pages.orders.erpImport.waitingDetail'));
    expect(yield* detailText(waiting, false)).not.toContain(czech('merchandise.pages.orders.detail.erpImport'));
  }),
);
