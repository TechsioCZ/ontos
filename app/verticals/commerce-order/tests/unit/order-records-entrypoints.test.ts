import { BuyerInvoicesRequestSchema } from '@app/commerce-order-contracts/buyer-invoices';
import { ORDER_BUYER_PORTAL_ROLE } from '@app/commerce-order-contracts/portal-roles';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Array as Arr, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ImportOrderInvoicesPayloadSchema } from '../../shared/actions/import-order-invoices.ts';
import { AcceptedOrdersRequestSchema } from '../../shared/apis/accepted-orders.ts';
import { importOrderInvoicesAction } from '../../src/actions/import-order-invoices.action.ts';
import { acceptedOrdersRead } from '../../src/api/accepted-orders.read.ts';
import { orderCommitmentStateRead } from '../../src/api/order-commitment-state.read.ts';
import { buyerInvoicesRead } from '../../src/api/buyer-invoices.read.ts';

const row = {
  amount: '-120.50',
  currencyCode: 'CZK',
  invoiceNumber: 'DOB-1',
  issuedAt: '2026-11-30',
  orderNumber: '0000000042',
  source: { issuerId: 'abra', recordId: '1', recordNamespace: 'invoice', routeScope: 'symmy' },
};
const admitted = (value: Schema.Json) =>
  Result.isSuccess(Schema.decodeUnknownResult(ImportOrderInvoicesPayloadSchema)(value, { onExcessProperty: 'error' }));
const rows = (size: number) => ({ invoices: Arr.replicate(row, size) });

describe('Order records entrypoints', () => {
  it('admits the integration workloads and the legal entity scope of each entrypoint', () => {
    expect(acceptedOrdersRead.descriptor.accessWorkload?.workloads).toEqual(['commerce.order.symmy-order-read']);
    expect(importOrderInvoicesAction.descriptor.accessWorkload?.workloads).toEqual([
      'commerce.order.symmy-invoice-import',
    ]);
    expect(acceptedOrdersRead.descriptor.entrypoint.authorization.kind).toBe('protected');
    expect(buyerInvoicesRead.descriptor.entrypoint.authorization.kind).toBe('protected');
    expect(ORDER_BUYER_PORTAL_ROLE.capabilities).toEqual([
      buyerInvoicesRead.descriptor.accessDeclaration?.key,
      orderCommitmentStateRead.descriptor.accessDeclaration?.key,
    ]);
    for (const descriptor of [
      acceptedOrdersRead.descriptor,
      buyerInvoicesRead.descriptor,
      importOrderInvoicesAction.descriptor,
    ]) {
      expect(descriptor.legalEntityScope).toBe('required');
    }
  });

  it('admits one Symmy batch of well-formed invoice rows', () => {
    expect(admitted(rows(SYMMY_BATCH_MAX_PLAN_ITEMS))).toBe(true);
    expect(admitted(rows(SYMMY_BATCH_MAX_PLAN_ITEMS + 1))).toBe(false);
    expect(admitted({ invoices: [] })).toBe(false);
    for (const change of [
      { amount: '1e3' },
      { amount: '1.1234567' },
      { currencyCode: 'czk' },
      { issuedAt: '2026-02-30' },
      { issuedAt: '2026-11-30T00:00:00Z' },
      { invoiceNumber: '' },
      { invoiceNumber: 'A\u0000B' },
    ]) {
      expect(admitted({ invoices: [{ ...row, ...change }] }), JSON.stringify(change)).toBe(false);
    }
    // A number no Order can have is answered for its row, not refused with the batch.
    expect(admitted({ invoices: [{ ...row, orderNumber: '42' }] })).toBe(true);
  });

  it('bounds the pages and lets no request name a buyer', () => {
    for (const schema of [AcceptedOrdersRequestSchema, BuyerInvoicesRequestSchema]) {
      const decode = Schema.decodeUnknownResult(schema);
      expect(Result.isSuccess(decode({ limit: 100, offset: 0 }))).toBe(true);
      for (const page of [
        { limit: 0, offset: 0 },
        { limit: 101, offset: 0 },
        { limit: 1, offset: -1 },
      ]) {
        expect(Result.isFailure(decode(page))).toBe(true);
      }
      expect(
        Result.isFailure(decode({ buyerPrincipalId: 'x', limit: 1, offset: 0 }, { onExcessProperty: 'error' })),
      ).toBe(true);
    }
  });
});
