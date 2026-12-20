import { Schema } from 'effect';

import { CategoryReasonSchema, CategoryRevisionSchema } from './create-product-category.ts';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

export const ReactivateProductCategoryPayloadSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  expectedRevision: CategoryRevisionSchema,
  reason: CategoryReasonSchema,
});
export type ReactivateProductCategoryPayload = typeof ReactivateProductCategoryPayloadSchema.Type;
export { CreateProductCategoryResultSchema as ReactivateProductCategoryResultSchema } from './create-product-category.ts';
