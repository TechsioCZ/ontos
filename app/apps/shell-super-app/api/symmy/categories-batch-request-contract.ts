import { SymmyCategoryRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

/**
 * The public body of `POST /categories/batch`: the ERP's categories, each named by its own id and its parent's. The
 * rows are refused when two name one category, when they name each other as parents in a cycle, and above
 * `SYMMY_BATCH_MAX_PLAN_ITEMS`, since each category is one plan item.
 */
export const SymmyCategoriesBatchRequestSchema = Schema.Struct({ categories: SymmyCategoryRowsSchema });
export type SymmyCategoriesBatchRequest = typeof SymmyCategoriesBatchRequestSchema.Type;
