import { Schema } from 'effect';

import { CategoryReasonSchema, CategoryRevisionSchema, CategoryNameSchema } from './create-product-category.ts';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

export const RenameProductCategoryPayloadSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  expectedRevision: CategoryRevisionSchema,
  name: CategoryNameSchema,
  reason: CategoryReasonSchema,
});
export type RenameProductCategoryPayload = typeof RenameProductCategoryPayloadSchema.Type;
export { CreateProductCategoryResultSchema as RenameProductCategoryResultSchema } from './create-product-category.ts';
