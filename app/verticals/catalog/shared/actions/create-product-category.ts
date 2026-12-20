import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { CatalogSourceCorrelationSchema } from '../domain/catalog-source-correlation.ts';

export const CategoryNameSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isTrimmed(),
);
export const CategoryReasonSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1000),
  Schema.isTrimmed(),
);
export const CategoryRevisionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0));
export const CategoryCounterSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
/** Order among siblings; equal positions fall back to the name. */
export const CategoryPositionSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));
const CategoryRecordSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  /** A hidden Category and its subtree are not shown to customers. */
  hidden: Schema.Boolean,
  lifecycle: Schema.Literals(['ACTIVE', 'RETIRED']),
  name: CategoryNameSchema,
  parentRef: Schema.optionalKey(ProductCategoryRefSchema),
  position: CategoryPositionSchema,
  revision: CategoryRevisionSchema,
});

export const CreateProductCategoryPayloadSchema = Schema.Struct({
  hidden: Schema.optionalKey(Schema.Boolean),
  name: CategoryNameSchema,
  parentRef: Schema.optionalKey(ProductCategoryRefSchema),
  position: Schema.optionalKey(CategoryPositionSchema),
  reason: CategoryReasonSchema,
  /** A record already created answers with its Category and creates nothing. */
  sourceCorrelation: Schema.optionalKey(CatalogSourceCorrelationSchema),
});
export type CreateProductCategoryPayload = typeof CreateProductCategoryPayloadSchema.Type;

export const CreateProductCategoryResultSchema = Schema.Struct({
  category: CategoryRecordSchema,
  changed: Schema.Boolean,
  hierarchyRevision: CategoryCounterSchema,
});

export class CategoryRevisionConflict extends Schema.TaggedError<CategoryRevisionConflict>()(
  'CategoryRevisionConflict',
  {
    actualRevision: CategoryRevisionSchema,
    categoryRef: ProductCategoryRefSchema,
    code: Schema.Literal('category_revision_conflict'),
    expectedRevision: CategoryRevisionSchema,
    reason: Schema.String,
  },
) {}
