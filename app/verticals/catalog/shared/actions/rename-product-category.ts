import { Schema } from 'effect';

import {
  CategoryNameSchema,
  CategoryPositionSchema,
  CategoryReasonSchema,
  CategoryRevisionSchema,
} from './create-product-category.ts';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

/** Sets the Category's own facts; an omitted position or visibility stays as it is. */
export const RenameProductCategoryPayloadSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  expectedRevision: CategoryRevisionSchema,
  hidden: Schema.optionalKey(Schema.Boolean),
  name: CategoryNameSchema,
  position: Schema.optionalKey(CategoryPositionSchema),
  reason: CategoryReasonSchema,
});
export type RenameProductCategoryPayload = typeof RenameProductCategoryPayloadSchema.Type;
export { CreateProductCategoryResultSchema as RenameProductCategoryResultSchema } from './create-product-category.ts';
