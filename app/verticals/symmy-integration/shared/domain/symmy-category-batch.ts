import { CatalogCategorySourceResponseSchema } from '@app/catalog/api/catalog-category-source';
import { CreateProductCategoryPayloadSchema } from '@app/catalog/api/create-product-category-action';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

/** The ERP's own id of a category. */
const SymmyCategoryIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isTrimmed(),
).pipe(Schema.brand('SymmyCategoryId'));

/**
 * One category as the ERP states it. A missing parent makes it a root category, a missing position is zero and a
 * missing `hidden` is false: the ERP sends whole objects, so what it leaves out is reset, not kept.
 */
const SymmyCategoryRowSchema = Schema.Struct({
  categoryId: SymmyCategoryIdSchema,
  hidden: CreateProductCategoryPayloadSchema.fields.hidden,
  name: CreateProductCategoryPayloadSchema.fields.name,
  parentId: Schema.optionalKey(SymmyCategoryIdSchema),
  position: CreateProductCategoryPayloadSchema.fields.position,
});

interface ParentRow {
  readonly categoryId: string;
  readonly parentId?: string | undefined;
}

/** Whether following `parentId` from any row ever returns to a row already passed. */
const hasParentCycle = (rows: readonly ParentRow[]): boolean => {
  const parents = new Map(rows.map(({ categoryId, parentId }) => [categoryId, parentId]));
  const acyclic = new Set<string>();
  return rows.some(({ categoryId }) => {
    const path = new Set<string>();
    let current: string | undefined = categoryId;
    while (current !== undefined && parents.has(current) && !acyclic.has(current)) {
      if (path.has(current)) {
        return true;
      }
      path.add(current);
      current = parents.get(current);
    }
    for (const passed of path) {
      acyclic.add(passed);
    }
    return false;
  });
};

export const SymmyCategoryRowsSchema = Schema.NonEmptyArray(SymmyCategoryRowSchema).check(
  Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
  Schema.makeFilter(
    (rows) =>
      new Set(rows.map(({ categoryId }) => categoryId)).size === rows.length || 'Two rows name the same category',
  ),
  Schema.makeFilter((rows) => !hasParentCycle(rows) || 'The categories name each other as parents in a cycle'),
);
export type SymmyCategoryRows = typeof SymmyCategoryRowsSchema.Type;

const sourcePart = CatalogSourceCorrelationSchema.fields.mappingRevision;

/** One category Catalog holds for the source record it was created under, as its source read states it. */
const heldCategories = CatalogCategorySourceResponseSchema.members[0].fields.categories;
export type SymmyCategoryFact = (typeof heldCategories.Type)[number];

/**
 * What Catalog holds for the categories the rows and their parents name, read when the request arrived, with the
 * source identity it was asked under. A record id no category answers to is absent.
 */
export const SymmyCategoryFactsSchema = Schema.Struct({
  categories: heldCategories.check(Schema.isMaxLength(2 * SYMMY_BATCH_MAX_PLAN_ITEMS)),
  issuerId: sourcePart,
  recordNamespace: sourcePart,
  routeScope: sourcePart,
});
export type SymmyCategoryFacts = typeof SymmyCategoryFactsSchema.Type;
