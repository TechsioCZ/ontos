import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyPriceListPricesBatchRequestSchema } from '../../api/symmy/price-lists-prices-batch-request-contract.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
const accepts = (body: Json) =>
  Result.isSuccess(
    Schema.decodeUnknownResult(SymmyPriceListPricesBatchRequestSchema, { onExcessProperty: 'error' })(body),
  );
const price = { amount: '25.50', currencyCode: 'CZK', sku: 'CARD-1' };
const body = (prices: Json) => ({ priceListCode: 'cz-wholesale', prices });
const distinct = (count: number) => Array.from({ length: count }, (_, index) => ({ ...price, sku: `CARD-${index}` }));

describe('Symmy price list prices batch request', () => {
  it('accepts a price named by the list code and the stock card code, with or without a date', () => {
    expect(accepts(body([price]))).toBe(true);
    expect(accepts(body([{ ...price, effectiveFrom: '2026-01-01T00:00:00Z' }]))).toBe(true);
  });

  it('normalizes a date without milliseconds', () => {
    const decoded = Schema.decodeUnknownSync(SymmyPriceListPricesBatchRequestSchema)(
      body([{ ...price, effectiveFrom: '2026-01-01T00:00:00Z' }]),
    );
    expect(decoded.prices[0].effectiveFrom).toBe('2026-01-01T00:00:00.000Z');
  });

  it('limits the request to one price up to a full plan', () => {
    expect(accepts(body(distinct(SYMMY_BATCH_MAX_PLAN_ITEMS)))).toBe(true);
    expect(accepts(body(distinct(SYMMY_BATCH_MAX_PLAN_ITEMS + 1)))).toBe(false);
    expect(accepts(body([]))).toBe(false);
    expect(accepts({ prices: [price] })).toBe(false);
  });

  it('refuses two rows for one stock card and currency', () => {
    expect(accepts(body([price, { ...price, amount: '30' }]))).toBe(false);
    expect(accepts(body([price, { ...price, currencyCode: 'EUR' }]))).toBe(true);
  });

  it('requires the stock card code, amount and currency, and takes no OntOS id or state', () => {
    for (const key of Object.keys(price)) {
      const rest = Object.fromEntries(Object.entries(price).filter(([name]) => name !== key));
      expect(accepts(body([rest])), key).toBe(false);
    }
    for (const extra of [
      { operation: 'DEFINE' },
      { priceId: 'x' },
      { productId: 'x' },
      { variantId: 'x' },
      { commercialScope: {} },
      { unitBasis: {} },
      { expectedRevision: {} },
    ]) {
      expect(accepts(body([{ ...price, ...extra }])), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts({ ...body([price]), priceGroupId: 'x' })).toBe(false);
  });

  it('checks amounts, currencies, codes and dates', () => {
    for (const extra of [
      { amount: '-1' },
      { amount: 25 },
      { amount: '1e3' },
      { currencyCode: 'czk' },
      { currencyCode: 'QQQ' },
      { sku: '' },
      { sku: ' CARD' },
      { effectiveFrom: 'soon' },
    ]) {
      expect(accepts(body([{ ...price, ...extra }])), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts(body([{ ...price, amount: '0' }]))).toBe(true);
  });
});
