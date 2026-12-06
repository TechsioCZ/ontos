import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { STOREFRONT_DISPLAY_PRICE_REQUEST, StorefrontPriceSchema } from '../../src/price.ts';

const asked = {
  quantity: '2',
  unitId: '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55',
  variantId: '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44',
};

describe('Storefront display price', () => {
  it('states the one way Pricing is asked, and publishes the same authority and Tax basis', () => {
    expect(STOREFRONT_DISPLAY_PRICE_REQUEST).toStrictEqual({
      authority: 'DISPLAY_ONLY',
      monetaryBoundary: 'PRE_TAX',
      occurrenceId: 'storefront-display',
      pricingBasisQuantity: '1',
    });
    const priced = {
      ...asked,
      amount: '200',
      authority: STOREFRONT_DISPLAY_PRICE_REQUEST.authority,
      currencyCode: 'CZK',
      evaluatedAt: '2026-12-01T08:00:00.000Z',
      outcome: 'PRICED',
      taxBasis: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
    };
    expect(Schema.is(StorefrontPriceSchema)(priced)).toBe(true);
    expect(Schema.is(StorefrontPriceSchema)({ ...priced, taxBasis: 'POST_TAX' })).toBe(false);
  });

  it('keeps each Pricing owner outcome apart, and a priced answer needs its amount', () => {
    for (const outcome of ['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT']) {
      const unpriced = { ...asked, authority: 'DISPLAY_ONLY', outcome };
      expect(Schema.is(StorefrontPriceSchema)(unpriced)).toBe(true);
    }
    expect(Schema.is(StorefrontPriceSchema)({ ...asked, authority: 'DISPLAY_ONLY', outcome: 'PRICED' })).toBe(false);
    expect(Schema.is(StorefrontPriceSchema)({ ...asked, authority: 'DISPLAY_ONLY', outcome: 'PRICE_RESOLVED' })).toBe(
      false,
    );
  });
});
