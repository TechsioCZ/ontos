import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyPriceListsBatchRequestSchema } from '../../api/symmy/price-lists-batch-upsert-request-contract.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
const decode = (body: Json) =>
  Schema.decodeUnknownResult(SymmyPriceListsBatchRequestSchema, { onExcessProperty: 'error' })(body);
const accepts = (body: Json) => Result.isSuccess(decode(body));
const list = {
  businessCode: 'CZ_WHOLESALE',
  code: 'cz-wholesale',
  description: 'Wholesale prices',
  effectiveFrom: '2026-01-01T00:00:00Z',
  name: 'CZ wholesale',
  purpose: 'Wholesale customers',
};
const price = { amount: '25.50', currencyCode: 'CZK', sku: 'CARD-1' };
const withList = (extra: Readonly<Record<string, Json>>) => ({ priceLists: [{ ...list, ...extra }] });
const withPrices = (prices: Json) => withList({ prices });

const lists = (count: number) => Array.from({ length: count }, (_, index) => ({ ...list, code: `list-${index}` }));
const prices = (count: number) => Array.from({ length: count }, (_, index) => ({ ...price, sku: `CARD-${index}` }));

describe('Symmy price lists batch upsert request', () => {
  it('accepts a list without prices, and a list with a price', () => {
    expect(accepts({ priceLists: [list] })).toBe(true);
    expect(accepts(withPrices([price]))).toBe(true);
  });

  it('normalizes a time without milliseconds to milliseconds', () => {
    const decoded = Schema.decodeUnknownSync(SymmyPriceListsBatchRequestSchema)({ priceLists: [list] });
    expect(decoded.priceLists[0].effectiveFrom).toBe('2026-01-01T00:00:00.000Z');
  });

  it('limits the request to as many price lists as one plan holds', () => {
    expect(accepts({ priceLists: lists(SYMMY_BATCH_MAX_PLAN_ITEMS) })).toBe(true);
    expect(accepts({ priceLists: lists(SYMMY_BATCH_MAX_PLAN_ITEMS + 1) })).toBe(false);
    expect(accepts({ priceLists: [] })).toBe(false);
    expect(accepts({})).toBe(false);
  });

  it('names a list once', () => {
    expect(accepts({ priceLists: [list, { ...list, name: 'Other name' }] })).toBe(false);
    expect(accepts({ priceLists: [list, { ...list, code: 'cz-retail' }] })).toBe(true);
  });

  it('limits price lists and prices together to one plan', () => {
    expect(accepts({ priceLists: [{ ...list, prices: prices(SYMMY_BATCH_MAX_PLAN_ITEMS - 1) }] })).toBe(true);
    expect(accepts({ priceLists: [{ ...list, prices: prices(SYMMY_BATCH_MAX_PLAN_ITEMS) }] })).toBe(false);
    const tenEach = Array.from({ length: Math.floor(SYMMY_BATCH_MAX_PLAN_ITEMS / 11) + 1 }, (_, index) => ({
      ...list,
      code: `list-${index}`,
      prices: prices(10),
    }));
    expect(accepts({ priceLists: tenEach })).toBe(false);
  });

  it('requires code, businessCode, name, description, purpose and effectiveFrom', () => {
    for (const key of Object.keys(list)) {
      const rest = Object.fromEntries(Object.entries(list).filter(([name]) => name !== key));
      expect(accepts({ priceLists: [rest] }), key).toBe(false);
    }
  });

  it('checks the owner limits of each price list field', () => {
    for (const extra of [
      { businessCode: 'cz_wholesale' },
      { businessCode: '1ABC' },
      { businessCode: 'A'.repeat(65) },
      { businessCode: '' },
      { code: '' },
      { code: 'a'.repeat(81) },
      { code: 'has space' },
      { code: 'slash/code' },
      { name: '' },
      { name: 'n'.repeat(161) },
      { description: 'd'.repeat(2001) },
      { purpose: 'p'.repeat(1001) },
      { effectiveFrom: 'tomorrow' },
      { effectiveFrom: '2026-01-01' },
    ]) {
      expect(accepts(withList(extra)), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts(withList({ businessCode: 'A'.repeat(64), code: 'a'.repeat(80) }))).toBe(true);
  });

  it('rejects an end date, type, status, customer group, metadata and the contract version', () => {
    for (const extra of [
      { effectiveTo: '2026-12-31T00:00:00Z' },
      { endsAt: '2026-12-31T00:00:00Z' },
      { type: 'WHOLESALE' },
      { status: 'ACTIVE' },
      { customerGroupCode: 'g' },
      { metadata: {} },
      { contractVersion: 'INTERNAL_C14' },
      { unknown: 1 },
    ]) {
      expect(accepts(withList(extra)), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts({ contractVersion: 'INTERNAL_C14', priceLists: [list] })).toBe(false);
    expect(accepts({ fixtureId: 'x', priceLists: [list] })).toBe(false);
  });

  it('takes a price by its stock card code and no OntOS id or state', () => {
    for (const key of Object.keys(price)) {
      const rest = Object.fromEntries(Object.entries(price).filter(([name]) => name !== key));
      expect(accepts(withPrices([rest])), key).toBe(false);
    }
    for (const extra of [
      { productId: 'x' },
      { variantId: 'x' },
      { commercialScope: {} },
      { unitBasis: {} },
      { amount: '-1' },
      { currencyCode: 'QQQ' },
      { effectiveFrom: 'soon' },
    ]) {
      expect(accepts(withPrices([{ ...price, ...extra }])), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts(withPrices([{ ...price, effectiveFrom: '2026-01-01T00:00:00Z' }]))).toBe(true);
    expect(accepts(withPrices([price, { ...price, amount: '30' }]))).toBe(false);
  });

  it('refuses null in any field', () => {
    expect(accepts(withList({ description: null }))).toBe(false);
    expect(accepts(withPrices([{ ...price, amount: null }]))).toBe(false);
    expect(accepts(withPrices(null))).toBe(false);
  });
});
