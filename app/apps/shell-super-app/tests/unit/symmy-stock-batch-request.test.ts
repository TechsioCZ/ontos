import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyStockBatchRequestSchema } from '../../api/symmy/stock-batch-request-contract.ts';

const unitId = '33333333-3333-4333-8333-333333333333';
const row = {
  businessObservedAt: '2026-01-01T10:00:00.000Z',
  locationKey: 'warehouse-1',
  quantity: '12.5',
  revision: '1',
  sku: 'item-1',
  sourceReference: 'erp-1',
};
// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
type Body = typeof Schema.Json.Type;
const decode = (body: Body) =>
  Schema.decodeUnknownResult(SymmyStockBatchRequestSchema, { onExcessProperty: 'error' })(body);
const accepts = (body: Body) => Result.isSuccess(decode(body));
const rows = (count: number) => Array.from({ length: count }, (_row, index) => ({ ...row, sku: `item-${index + 1}` }));

describe('Symmy stock batch request', () => {
  it('accepts one row up to a full plan', () => {
    expect(accepts({ stock: [row] })).toBe(true);
    expect(accepts({ stock: rows(SYMMY_BATCH_MAX_PLAN_ITEMS) })).toBe(true);
  });

  it('takes one row for a stock card at a warehouse', () => {
    expect(accepts({ stock: [row, { ...row, quantity: '3', revision: '2' }] })).toBe(false);
    expect(accepts({ stock: [row, { ...row, locationKey: 'warehouse-2' }] })).toBe(true);
    expect(accepts({ stock: [row, { ...row, sku: 'item-2' }] })).toBe(true);
  });

  it('accepts canonical amounts', () => {
    for (const amount of ['0', '1', '12.5', '0.000000001', `${'9'.repeat(29)}.123456789`]) {
      expect(accepts({ stock: [{ ...row, quantity: amount }] }), amount).toBe(true);
    }
  });

  it('rejects a missing, empty, oversized or wrongly typed stock list', () => {
    expect(accepts({})).toBe(false);
    expect(accepts({ stock: [] })).toBe(false);
    expect(accepts({ stock: rows(SYMMY_BATCH_MAX_PLAN_ITEMS + 1) })).toBe(false);
    expect(accepts({ stock: row })).toBe(false);
    expect(accepts({ stock: null })).toBe(false);
  });

  it('requires only the ERP keys and the quantity', () => {
    const bare = { locationKey: row.locationKey, quantity: row.quantity, sku: row.sku };
    expect(accepts({ stock: [bare] })).toBe(true);
    expect(accepts({ stock: [{ ...bare, businessObservedAt: row.businessObservedAt }] })).toBe(true);
    for (const key of Object.keys(bare)) {
      const rest = Object.fromEntries(Object.entries(bare).filter(([name]) => name !== key));
      expect(accepts({ stock: [rest] }), key).toBe(false);
    }
  });

  it('refuses a sent revision or source reference without the time it was observed', () => {
    const { businessObservedAt: _observed, revision, sourceReference, ...bare } = row;
    expect(accepts({ stock: [{ ...bare, revision }] })).toBe(false);
    expect(accepts({ stock: [{ ...bare, sourceReference }] })).toBe(false);
  });

  it('rejects null in any field', () => {
    for (const key of Object.keys(row)) {
      expect(accepts({ stock: [{ ...row, [key]: null }] }), key).toBe(false);
    }
  });

  it('rejects a non-canonical or numeric amount', () => {
    for (const amount of [
      '12.50',
      '012',
      '-1',
      '+1',
      '1e3',
      '1.',
      '.5',
      '',
      ' 1',
      '1.0',
      '9'.repeat(30),
      '0.1234567891',
    ]) {
      expect(accepts({ stock: [{ ...row, quantity: amount }] }), amount).toBe(false);
    }
    expect(accepts({ stock: [{ ...row, quantity: 12.5 }] })).toBe(false);
  });

  it('rejects text outside 1 to 300 characters or untrimmed', () => {
    for (const key of ['sku', 'locationKey', 'revision', 'sourceReference']) {
      expect(accepts({ stock: [{ ...row, [key]: '' }] }), key).toBe(false);
      expect(accepts({ stock: [{ ...row, [key]: 'a'.repeat(301) }] }), key).toBe(false);
      expect(accepts({ stock: [{ ...row, [key]: 'a'.repeat(300) }] }), key).toBe(true);
      expect(accepts({ stock: [{ ...row, [key]: ' a ' }] }), key).toBe(false);
    }
  });

  it('accepts ISO datetimes and normalizes them to UTC', () => {
    for (const businessObservedAt of [
      '2026-01-01T10:00:00Z',
      '2026-01-01T10:00:00.5Z',
      '2026-01-01T10:00:00.123456789Z',
      '2026-01-01T12:00:00+02:00',
    ]) {
      expect(accepts({ stock: [{ ...row, businessObservedAt }] }), businessObservedAt).toBe(true);
    }
    const decoded = Schema.decodeUnknownSync(SymmyStockBatchRequestSchema)({
      stock: [{ ...row, businessObservedAt: '2026-01-01T12:00:00+02:00' }],
    });
    expect(decoded.stock[0].businessObservedAt?.epochMilliseconds).toBe(Date.parse('2026-01-01T10:00:00Z'));
  });

  it('rejects a time that is not a datetime', () => {
    for (const businessObservedAt of ['yesterday', 'now', '', 1_767_262_800_000, null]) {
      expect(accepts({ stock: [{ ...row, businessObservedAt }] }), String(businessObservedAt)).toBe(false);
    }
  });

  it('takes a plain amount and no unit', () => {
    for (const quantity of [{ amount: '1' }, { amount: '1', unitId }]) {
      expect(accepts({ stock: [{ ...row, quantity }] }), JSON.stringify(quantity)).toBe(false);
    }
  });

  it('rejects reserved quantity, the contract version, selectors and unknown properties', () => {
    for (const extra of [
      { reservedQuantity: '1' },
      { contractVersion: 'INTERNAL_C14' },
      { itemKey: 'a' },
      { unitId },
      { ean: 'a' },
      { variantId: 'a' },
      { inventoryItemId: 'a' },
      { unknown: true },
    ]) {
      expect(accepts({ stock: [{ ...row, ...extra }] }), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts({ contractVersion: 'INTERNAL_C14', stock: [row] })).toBe(false);
    expect(accepts({ fixtureId: 'x', stock: [row] })).toBe(false);
    expect(accepts({ stock: [row], unknown: 1 })).toBe(false);
  });
});
