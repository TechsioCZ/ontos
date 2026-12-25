import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontProductListingRequestSchema,
  StorefrontProductListingResponseSchema,
} from '../../src/apis/storefront-product-listing.ts';
import {
  StorefrontProductVisibilityRequestSchema,
  StorefrontProductVisibilityResponseSchema,
} from '../../src/apis/storefront-product-visibility.ts';
import {
  STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM,
  StorefrontPurchaseEligibilityRequestSchema,
} from '../../src/apis/storefront-purchase-eligibility.ts';

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const listing = Schema.decodeUnknownResult(StorefrontProductListingRequestSchema, { onExcessProperty: 'error' });
const detail = Schema.decodeUnknownResult(StorefrontProductVisibilityRequestSchema, { onExcessProperty: 'error' });

it('accepts only a Market selector and Product ids, never a caller-stated context or visitor', () => {
  expect(Result.isSuccess(listing({ productIds: [id(1)] }))).toBe(true);
  expect(Result.isSuccess(detail({ marketId: id(2), productId: id(1) }))).toBe(true);
  for (const field of ['storefrontAppId', 'tenantId', 'sellingLegalEntityId', 'channel', 'guestEvidence', 'subject']) {
    expect(Result.isFailure(listing({ [field]: id(3), productIds: [id(1)] }))).toBe(true);
    expect(Result.isFailure(detail({ [field]: id(3), productId: id(1) }))).toBe(true);
  }
});

it('bounds a listing to fifty distinct canonical Product ids', () => {
  const full = Array.from({ length: 50 }, (_value, index) => id(index));
  expect(Result.isSuccess(listing({ productIds: full }))).toBe(true);
  // An empty list asks only whether the Market and the visibility configuration can answer.
  expect(Result.isSuccess(listing({ productIds: [] }))).toBe(true);
  const nonUuid = '11111111-1111-1111-1111-111111111111';
  expect(Result.isFailure(detail({ productId: nonUuid }))).toBe(true);
  expect(Result.isFailure(detail({ marketId: nonUuid, productId: id(1) }))).toBe(true);
  for (const productIds of [[...full, id(99)], [id(1), id(1)], ['SKU-1'], [id(1).replaceAll('0', 'A')], [nonUuid]]) {
    expect(Result.isFailure(listing({ productIds }))).toBe(true);
  }
});

it('has no total, omitted identity or reason to state', () => {
  const strict = { onExcessProperty: 'error' } as const;
  const evaluated = { channel: 'B2C', disclosableProductIds: [], marketId: id(1), outcome: 'EVALUATED' };
  expect(Result.isSuccess(Schema.decodeUnknownResult(StorefrontProductListingResponseSchema, strict)(evaluated))).toBe(
    true,
  );
  for (const field of ['total', 'omittedProductIds', 'omittedCount', 'reason', 'partial']) {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(StorefrontProductListingResponseSchema, strict)({ ...evaluated, [field]: 1 }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          StorefrontProductVisibilityResponseSchema,
          strict,
        )({ [field]: 1, outcome: 'NOT_DISCLOSABLE' }),
      ),
    ).toBe(true);
  }
});

it('asks about one to twelve exact Selections in one Market, each within one Tenant', () => {
  const purchase = Schema.decodeUnknownResult(StorefrontPurchaseEligibilityRequestSchema, {
    onExcessProperty: 'error',
  });
  const ref = (resourceType: string, tenantId = id(1)) => ({
    moduleId: 'commerce.catalog',
    resourceId: id(2),
    resourceType: `commerce.catalog.${resourceType}`,
    tenantId,
  });
  const item = {
    amount: '1',
    selection: { productRef: ref('product'), variantRef: ref('variant') },
    unitRef: ref('product-unit'),
  };
  const items = (count: number) => Array.from({ length: count }, () => item);
  const accepted = [1, STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM];
  expect(accepted.every((count) => Result.isSuccess(purchase({ items: items(count), marketId: id(3) })))).toBe(true);
  const refused = [
    { items: [], marketId: id(3) },
    { items: items(STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM + 1), marketId: id(3) },
    { items: [item, { ...item, unitRef: ref('product-unit', id(9)) }], marketId: id(3) },
    { items: [{ ...item, storefrontAppId: 'shop' }], marketId: id(3) },
    { items: items(1), marketId: id(3), tenantId: id(1) },
    // The question about one Selection has no other form.
    { ...item, marketId: id(3) },
  ];
  expect(refused.map((request) => Result.isFailure(purchase(request)))).toEqual(refused.map(() => true));
});
