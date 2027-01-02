import { randomUUID } from 'node:crypto';
import { SubmitStorefrontWithdrawalCommandSchema } from '@app/merchandise-storefront-contracts/withdrawal';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { readStorefrontWithdrawals, submitStorefrontWithdrawal } from '../../src/services/storefront-withdrawals.ts';
import type { StoreScope } from '../../src/services/merchandise-store.ts';
import { catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseTestDatabase } from './support/merchandise-database.ts';

const order = {
  channel: 'STOREFRONT',
  clientRequestId: 'secret-request-1',
  contact: { email: 'jana@example.cz', name: 'Jana Nováková' },
  createdAt: '2026-12-01T08:00:00.000Z',
  history: [
    { after: 'Vytvořeno', at: '2026-12-01T08:00:00.000Z', kind: 'CREATED' },
    { after: 'Dokončená', at: '2026-12-18T10:00:00.000Z', kind: 'STATUS' },
  ],
  id: 'o1',
  lines: [
    {
      productId: 'p1',
      productName: 'P1',
      quantity: 1,
      sku: 'P1',
      taxClassificationCode: 'cz.vat.standard',
      unitPriceMinor: 100,
      vatRate: 21,
    },
  ],
  number: 'OBJ-2026-0030',
  partyId: 'storefront-guest',
  status: 'DELIVERED',
  totalMinor: 100,
  totalVatMinor: 17,
  updatedAt: '2026-12-18T10:00:00.000Z',
  withdrawalInstructionProvided: true,
};
const erpState = {
  erpDocumentId: 'erp-1',
  observedAt: '2026-12-18T09:00:00.000Z',
  shipments: [{ deliveredAt: '2026-12-15T10:00:00.000Z' }],
};
const state = decodeState({ ...catalogInput, orders: [{ ...order, erpState }] });

const submittedAt = DateTime.makeUnsafe('2026-12-29T10:00:00.000Z');
const command = Schema.decodeUnknownSync(SubmitStorefrontWithdrawalCommandSchema)({
  _tag: 'SubmitStorefrontWithdrawal',
  customerEmail: 'JANA@example.cz',
  customerName: 'Jana Nováková',
  orderNumber: 'OBJ-2026-0030',
  requestId: '77777777-7777-4777-8777-777777777777',
});

const submit = (
  db: MerchandiseTestDatabase,
  scope: StoreScope,
  overrides: { readonly customerEmail?: string; readonly requestId?: string } = {},
) =>
  Schema.decodeUnknownEffect(SubmitStorefrontWithdrawalCommandSchema)({ ...command, ...overrides }).pipe(
    Effect.flatMap((decoded) =>
      db.transaction((transaction) =>
        submitStorefrontWithdrawal(transaction, scope, decoded, {
          invocationId: randomUUID(),
          now: submittedAt,
        }),
      ),
    ),
  );

const iso = (value: DateTime.Utc | undefined) => (value === undefined ? undefined : DateTime.formatIso(value));

it.live('records one withdrawal per order, hides foreign order details and keeps the exact declaration', () =>
  withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* withdrawalPersistence() {
      expect(yield* submit(db, scope, { customerEmail: 'other@example.cz' })).toStrictEqual({
        outcome: 'NOT_VERIFIED',
      });
      expect(yield* submit(db, scope, { requestId: randomUUID() })).toMatchObject({
        deadlineAt: '2026-12-29',
        deadlineState: 'TIMELY',
        outcome: 'RECORDED',
      });
      const recorded = yield* submit(db, scope);
      expect(recorded).toMatchObject({ deadlineState: 'TIMELY', outcome: 'REPLAYED' });
      expect(iso(recorded.submittedAt)).toBe('2026-12-29T10:00:00.000Z');
      expect('declarationText' in recorded).toBe(false);
      const rows = yield* db.transaction((transaction) => readStorefrontWithdrawals(transaction, scope));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        customerEmail: 'JANA@example.cz',
        customerName: 'Jana Nováková',
        deadlineAt: '2026-12-29',
        deadlineState: 'TIMELY',
        deliveryDate: '2026-12-15',
        orderId: order.id,
        orderNumber: 'OBJ-2026-0030',
      });
      expect(iso(rows[0]?.submittedAt)).toBe('2026-12-29T10:00:00.000Z');
      expect(rows[0]?.declarationText).toContain('Jméno a příjmení: Jana Nováková');
      expect(rows[0]?.declarationText).toContain('E-mail: JANA@example.cz');
      expect(rows[0]?.declarationText).toContain('Datum a čas odeslání: 29. 12. 2026 11:00');
      expect(rows[0]?.declarationText).toContain('Tímto odstupuji od kupní smlouvy');
      // Another company's order number is the same generic refusal, never foreign data.
      const foreignScope = { legalEntityId: randomUUID(), tenantId: randomUUID() };
      expect(yield* submit(db, foreignScope)).toStrictEqual({ outcome: 'NOT_VERIFIED' });
    }),
  ),
);

it.live('records a completed order without proof of receipt for deadline review', () =>
  withMerchandise(decodeState({ ...catalogInput, orders: [order] }), ({ db, scope }) =>
    Effect.gen(function* missingReceipt() {
      expect(yield* submit(db, scope)).toMatchObject({
        deadlineState: 'UNKNOWN_DELIVERY_DATE',
        outcome: 'RECORDED',
      });
    }),
  ),
);
