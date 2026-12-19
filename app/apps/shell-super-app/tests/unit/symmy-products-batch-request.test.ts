import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { priceGroupId, productId, unitId } from './symmy-price-requests.fixtures.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
const accepts = (body: Json) =>
  Result.isSuccess(Schema.decodeUnknownResult(SymmyProductsBatchRequestSchema, { onExcessProperty: 'error' })(body));
const variant = { sku: 'SKU-1-A' };
const product = { name: 'Product', sku: 'SKU-1', variants: [variant] };
const withProduct = (extra: Readonly<Record<string, Json>>) => ({ products: [{ ...product, ...extra }] });
const withVariant = (extra: Readonly<Record<string, Json>>) => withProduct({ variants: [{ ...variant, ...extra }] });
const price = { amount: '10.5', currencyCode: 'CZK' };
const texts = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ locale: `en-x-fixture-${index}`, name: 'N' }));
const distinctProducts = (count: number, extra: Readonly<Record<string, Json>> = {}) => ({
  products: Array.from({ length: count }, (_, index) => ({
    ...product,
    sku: `P-${index}`,
    variants: [{ ...variant, ...extra, sku: `V-${index}` }],
  })),
});

describe('Symmy products batch request: products', () => {
  it('accepts the minimal product and a full product', () => {
    expect(accepts({ products: [product] })).toBe(true);
    expect(
      accepts(
        withProduct({
          description: 'Long text',
          lifecycle: 'ACTIVE',
          localized: [{ description: 'Popis', locale: 'cs-CZ', name: 'Produkt' }],
        }),
      ),
    ).toBe(true);
  });

  it('limits the request to one product up to a full plan', () => {
    expect(accepts(distinctProducts(SYMMY_BATCH_MAX_PLAN_ITEMS))).toBe(true);
    expect(accepts(distinctProducts(SYMMY_BATCH_MAX_PLAN_ITEMS + 1))).toBe(false);
    expect(accepts({ products: [] })).toBe(false);
    expect(accepts({})).toBe(false);
  });

  it('requires a name, a SKU and at least one variant with a SKU', () => {
    expect(accepts({ products: [{ sku: 'S', variants: [variant] }] })).toBe(false);
    expect(accepts({ products: [{ name: 'P', variants: [variant] }] })).toBe(false);
    expect(accepts(withProduct({ variants: [{}] }))).toBe(false);
    expect(accepts(withProduct({ variants: [] }))).toBe(false);
    expect(accepts(withProduct({ sku: '' }))).toBe(false);
    expect(accepts(withProduct({ sku: 's'.repeat(301) }))).toBe(false);
    expect(accepts(withVariant({ sku: '' }))).toBe(false);
    expect(accepts(withProduct({ name: '' }))).toBe(false);
    expect(accepts(withProduct({ name: 'n'.repeat(241) }))).toBe(false);
    expect(accepts(withProduct({ name: 'n'.repeat(240) }))).toBe(true);
    expect(accepts(withProduct({ description: 'd'.repeat(4001) }))).toBe(false);
    expect(accepts(withProduct({ description: 'd'.repeat(4000) }))).toBe(true);
  });

  it('refuses a product SKU or a variant SKU named twice anywhere in the request', () => {
    expect(accepts({ products: [product, { ...product, variants: [{ sku: 'other' }] }] })).toBe(false);
    expect(accepts({ products: [product, { ...product, sku: 'other' }] })).toBe(false);
    expect(accepts(withProduct({ variants: [variant, variant] }))).toBe(false);
    // A card without grouping is a product and a variant of one code.
    expect(accepts(withProduct({ variants: [{ sku: product.sku }] }))).toBe(true);
  });

  it('refuses what the owner cannot store, so no admitted request fails to plan', () => {
    expect(accepts(withProduct({ name: '   ' }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: ' cs', name: 'x' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs', name: '   ' }] }))).toBe(false);
    expect(accepts(withVariant({ localized: [{ description: '', locale: 'cs' }] }))).toBe(false);
  });

  it('limits a product to thirty-two owner effects and a request to the plan items of one plan', () => {
    expect(accepts(withVariant({ localized: texts(31) }))).toBe(true);
    expect(accepts(withVariant({ localized: texts(32) }))).toBe(false);
    // Each of these is two items: the product and its price.
    const half = Math.floor(SYMMY_BATCH_MAX_PLAN_ITEMS / 2);
    expect(accepts(distinctProducts(half, { prices: [price] }))).toBe(true);
    expect(accepts(distinctProducts(half + 1, { prices: [price] }))).toBe(false);
  });

  it('checks the lifecycle and localized texts', () => {
    expect(accepts(withProduct({ lifecycle: 'WORK_IN_PROGRESS' }))).toBe(false);
    expect(accepts(withProduct({ lifecycle: 'active' }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ name: 'x' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: '' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'l'.repeat(101) }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs', name: 'n'.repeat(241) }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ description: 'd'.repeat(4001), locale: 'cs' }] }))).toBe(false);
    expect(accepts(withProduct({ localized: [{ locale: 'cs' }] }))).toBe(true);
  });

  it('refuses every OntOS id and every field no route writes, on both levels', () => {
    for (const extra of [
      { identifier: { type: 'sku', value: 'x' } },
      { categoryIds: [] },
      { productTypeId: productId },
      { brand: { kind: 'unknown' } },
      { manufacturer: {} },
      { relationships: [] },
      { sizeIds: [] },
      { attributes: [] },
      { media: [] },
      { gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' } },
    ]) {
      expect(accepts(withProduct(extra)), JSON.stringify(extra)).toBe(false);
    }
    for (const extra of [{ identifier: { type: 'variantId', value: 'x' } }, { attributes: [] }]) {
      expect(accepts(withVariant(extra)), JSON.stringify(extra)).toBe(false);
    }
  });

  it('rejects product-level prices, the contract version, a fixture id and unknown properties', () => {
    for (const extra of [
      { prices: [price] },
      { contractVersion: 'INTERNAL_C14' },
      { fixtureId: 'x' },
      { unknown: 1 },
      { metadata: {} },
    ]) {
      expect(accepts(withProduct(extra)), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts({ contractVersion: 'INTERNAL_C14', products: [product] })).toBe(false);
    expect(accepts({ plan: {}, products: [product] })).toBe(false);
  });
});

describe('Symmy products batch request: variants', () => {
  it('accepts a variant with every field', () => {
    expect(
      accepts(
        withVariant({
          gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' },
          lifecycle: 'WORK_IN_PROGRESS',
          localized: [{ locale: 'cs', name: 'Varianta' }],
        }),
      ),
    ).toBe(true);
  });

  it('checks the GTIN and the lifecycle', () => {
    expect(accepts(withVariant({ gtin: { code: '8590000000011' } }))).toBe(false);
    expect(accepts(withVariant({ gtin: { effectiveAt: '2026-01-01T00:00:00Z' } }))).toBe(false);
    expect(accepts(withVariant({ gtin: { code: '8590000000011', effectiveAt: 'soon' } }))).toBe(false);
    expect(accepts(withVariant({ lifecycle: 'DRAFT' }))).toBe(false);
    expect(accepts(withVariant({ lifecycle: 'ACTIVE' }))).toBe(true);
    expect(accepts(withVariant({ lifecycle: 'RETIRED' }))).toBe(true);
  });

  it('accepts a price with its amount, currency, effective instant and price group code only', () => {
    expect(accepts(withVariant({ prices: [price] }))).toBe(true);
    expect(
      accepts(
        withVariant({
          prices: [{ ...price, effectiveFrom: '2026-01-01T00:00:00Z', priceGroupCode: 'cz-wholesale' }],
        }),
      ),
    ).toBe(true);
  });

  it('rejects a bad price, and every fact the route enrollment owns', () => {
    for (const extra of [
      { amount: '-1' },
      { amount: 10 },
      { amount: '1.1234567891' },
      { currencyCode: 'czk' },
      { currencyCode: 'QQQ' },
      { effectiveFrom: 'soon' },
      { priceGroupCode: '' },
      { commercialScope: { channelId: 'B2B' } },
      { unitBasis: { quantity: '1', unitId } },
      { priceId: productId },
      { priceGroupId },
    ]) {
      expect(accepts(withVariant({ prices: [{ ...price, ...extra }] })), JSON.stringify(extra)).toBe(false);
    }
    expect(accepts(withVariant({ prices: [{ currencyCode: 'CZK' }] }))).toBe(false);
    expect(accepts(withVariant({ prices: [{ amount: '1' }] }))).toBe(false);
  });

  it('rejects unknown variant properties and null', () => {
    expect(accepts(withVariant({ name: 'x' }))).toBe(false);
    expect(accepts(withVariant({ unknown: 1 }))).toBe(false);
    expect(accepts(withVariant({ prices: null }))).toBe(false);
    expect(accepts(withProduct({ description: null }))).toBe(false);
  });
});
