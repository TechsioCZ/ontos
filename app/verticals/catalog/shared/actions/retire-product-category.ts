import { Schema } from 'effect';

import { CategoryReasonSchema, CategoryRevisionSchema } from './create-product-category.ts';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

export const RetireProductCategoryPayloadSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  expectedRevision: CategoryRevisionSchema,
  reason: CategoryReasonSchema,
});
export type RetireProductCategoryPayload = typeof RetireProductCategoryPayloadSchema.Type;
export { CreateProductCategoryResultSchema as RetireProductCategoryResultSchema } from './create-product-category.ts';
