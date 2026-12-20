import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  mapSymmyStockBatchRequest,
  SymmyStockBatchResponseSchema,
} from '../../api/symmy/stock-batch-public-contract.ts';
import { SymmyStockBatchRequestSchema } from '../../api/symmy/stock-batch-request-contract.ts';

const row = (sku: string, businessObservedAt: string) => ({
  businessObservedAt,
  locationKey: 'warehouse-1',
  quantity: '12.5',
  revision: '1',
  sku,
  sourceReference: `erp-${sku}`,
});

describe('Symmy stock batch public mapping', () => {
  const decode = Schema.decodeUnknownSync(SymmyStockBatchRequestSchema);

  it('hands the rows to the owner admission in request order with canonical instants', () => {
    const rows = mapSymmyStockBatchRequest(
      decode({ stock: [row('item-2', '2026-01-01T10:00:00Z'), row('item-1', '2026-01-01T12:00:00+02:00')] }),
    );
    expect(rows.map(({ itemKey }) => itemKey)).toEqual(['item-2', 'item-1']);
    expect(rows.map(({ businessObservedAt }) => businessObservedAt)).toEqual([
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:00.000Z',
    ]);
    expect(Object.keys(rows[0] ?? {}).toSorted()).toEqual([
      'businessObservedAt',
      'itemKey',
      'locationKey',
      'quantity',
      'revision',
      'sourceReference',
    ]);
  });

  it('adds no evidence the caller did not send, so a replay is the same intent', () => {
    expect(
      mapSymmyStockBatchRequest(decode({ stock: [{ locationKey: 'warehouse-1', quantity: '3', sku: 'a' }] })),
    ).toEqual([{ itemKey: 'a', locationKey: 'warehouse-1', quantity: '3' }]);
  });

  it('is the same for the same content however the instant is written', () => {
    expect(mapSymmyStockBatchRequest(decode({ stock: [row('a', '2026-01-01T10:00:00Z')] }))).toEqual(
      mapSymmyStockBatchRequest(decode({ stock: [row('a', '2026-01-01T10:00:00.000Z')] })),
    );
  });
});

describe('Symmy stock batch response', () => {
  const item = {
    effects: [
      { effectId: '20000000-0000-4000-8000-000000000001', owner: 'commerce.inventory', status: 'accepted_change' },
    ],
    itemId: '30000000-0000-4000-8000-000000000001',
    locationKey: 'warehouse-1',
    outcome: 'accepted',
    sku: 'item-1',
  };
  const decode = Schema.decodeUnknownResult(SymmyStockBatchResponseSchema, { onExcessProperty: 'error' });

  it('requires the keys of the submitted row on every item', () => {
    expect(Result.isSuccess(decode({ items: [item] }))).toBe(true);
    const { sku: _sku, ...withoutSku } = item;
    const { locationKey: _location, ...withoutLocationKey } = item;
    expect(Result.isFailure(decode({ items: [withoutSku] }))).toBe(true);
    expect(Result.isFailure(decode({ items: [withoutLocationKey] }))).toBe(true);
    expect(Result.isFailure(decode({ items: [] }))).toBe(true);
  });

  it('carries no contract version', () => {
    expect(Result.isFailure(decode({ items: [{ ...item, contractVersion: 'INTERNAL_C14' }] }))).toBe(true);
  });
});
