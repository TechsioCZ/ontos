import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

const categoryRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product-category',
  tenantId: '11111111-1111-4111-8111-111111111111',
};

it('round-trips the exact Catalog Product Category identity', () => {
  const decoded = Schema.decodeUnknownSync(ProductCategoryRefSchema)(categoryRef);
  expect(decoded).toEqual(categoryRef);
  expect(Schema.encodeSync(ProductCategoryRefSchema)(decoded)).toEqual(categoryRef);
});

it.each([
  { moduleId: 'commerce.search' },
  { resourceType: 'commerce.catalog.product' },
  { resourceId: 'category-slug' },
  { resourceId: ` ${categoryRef.resourceId}` },
  { tenantId: 'not-a-uuid' },
  { tenantId: `${categoryRef.tenantId} ` },
])('rejects a foreign owner/type or invalid UUID identity %j', (replacement) => {
  expect(() => Schema.decodeUnknownSync(ProductCategoryRefSchema)({ ...categoryRef, ...replacement })).toThrow();
});
