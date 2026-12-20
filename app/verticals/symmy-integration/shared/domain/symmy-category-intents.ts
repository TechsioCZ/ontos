import { CreateProductCategoryPayloadSchema } from '@app/catalog/api/create-product-category-action';
import { MoveProductCategoryPayloadSchema } from '@app/catalog/api/move-product-category-action';
import { ReactivateProductCategoryPayloadSchema } from '@app/catalog/api/reactivate-product-category-action';
import { RenameProductCategoryPayloadSchema } from '@app/catalog/api/rename-product-category-action';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { Schema } from 'effect';

/** The reason every Symmy category write states. The caller never supplies it. */
export const SYMMY_CATEGORY_REASON = 'Symmy category import';

const dependencyKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));
const effectReference = Schema.Struct({
  effectKey: dependencyKey.pipe(Schema.brand('SymmyExecutionEffectKey')),
  itemKey: dependencyKey.pipe(Schema.brand('SymmyExecutionItemKey')),
});

const createFields = CreateProductCategoryPayloadSchema.fields;
const moveFields = MoveProductCategoryPayloadSchema.fields;

/**
 * What one category effect asks. The two `UnderParent` intents name the create effect of a parent the same job makes:
 * the adapter takes the parent's category ref from that effect's receipt and records the plain command.
 */
export const SymmyCategoryIntentSchema = Schema.Union([
  Schema.TaggedStruct('CatalogCategoryCreate', { payload: CreateProductCategoryPayloadSchema }),
  Schema.TaggedStruct('CatalogCategoryRename', { payload: RenameProductCategoryPayloadSchema }),
  Schema.TaggedStruct('CatalogCategoryMove', { payload: MoveProductCategoryPayloadSchema }),
  Schema.TaggedStruct('CatalogCategoryCreateUnderParent', {
    parent: effectReference,
    payload: Schema.Struct({
      hidden: createFields.hidden,
      name: createFields.name,
      position: createFields.position,
      reason: createFields.reason,
      sourceCorrelation: createFields.sourceCorrelation,
    }),
  }),
  Schema.TaggedStruct('CatalogCategoryMoveUnderParent', {
    parent: effectReference,
    payload: Schema.Struct({
      categoryRef: moveFields.categoryRef,
      expectedRevision: moveFields.expectedRevision,
      reason: moveFields.reason,
    }),
  }),
  /**
   * A row nothing is written to: it cannot be written (retired), or its parent is neither in the request nor known to
   * Catalog.
   */
  Schema.TaggedStruct('CatalogCategoryKeep', {
    verdict: Schema.Literals(['CONFLICT', 'UNRESOLVED']),
  }),
  /** A retired category the ERP sends again, brought back before anything is written to or placed under it. */
  Schema.TaggedStruct('CatalogCategoryReactivate', { payload: ReactivateProductCategoryPayloadSchema }),
]);
export type SymmyCategoryIntent = typeof SymmyCategoryIntentSchema.Type;

/** What a create effect answered, which a child's effect takes its parent from. */
export const SymmyCategoryReceiptSchema = Schema.TaggedStruct('CategoryCreated', {
  categoryRef: ProductCategoryRefSchema,
});
