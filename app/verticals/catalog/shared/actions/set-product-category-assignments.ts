import { Schema } from 'effect';

import { CategoryCounterSchema, CategoryReasonSchema } from './create-product-category.ts';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';

/** The most direct Categories one statement names. */
const ASSIGNMENT_SET_LIMIT = 50;

export const SetProductCategoryAssignmentsPayloadSchema = Schema.Struct({
  /** The whole set of the Product's direct Categories; empty takes every one away. */
  categoryRefs: Schema.Array(ProductCategoryRefSchema).check(
    Schema.isMaxLength(ASSIGNMENT_SET_LIMIT),
    Schema.makeFilter(
      (refs) =>
        new Set(refs.map(({ resourceId }) => resourceId)).size === refs.length || 'Category refs must be distinct',
    ),
  ),
  productRef: ProductRefSchema,
  reason: CategoryReasonSchema,
});
export type SetProductCategoryAssignmentsPayload = typeof SetProductCategoryAssignmentsPayloadSchema.Type;

export const SetProductCategoryAssignmentsResultSchema = Schema.Struct({
  added: Schema.Array(ProductCategoryRefSchema),
  assignmentRevision: CategoryCounterSchema,
  changed: Schema.Boolean,
  productRef: ProductRefSchema,
  removed: Schema.Array(ProductCategoryRefSchema),
});
