import { productCategories, productCategoryAssignments } from '../../src/database/schema.ts';

/** What the Category statement answers from the stored rows of both tables: each Category with its assignment, if any. */
export const categoryAssignmentRows = (stored: ReadonlyMap<unknown, readonly object[]>) => {
  const assignments = stored.get(productCategoryAssignments) ?? [];
  return (stored.get(productCategories) ?? []).map((category) => {
    const assignment = assignments.find(
      (row) => 'categoryId' in row && 'categoryId' in category && row.categoryId === category.categoryId,
    );
    return { category, productId: assignment !== undefined && 'productId' in assignment ? assignment.productId : null };
  });
};
