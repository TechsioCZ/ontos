import { Schema } from 'effect';
import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { ProductRefSchema } from '../resources/product.ts';

const isAssignmentChange = (changeKind: string) => changeKind.startsWith('ASSIGNMENT_');

/**
 * One committed Category change. A hierarchy change names the Category and the tenant hierarchy revision
 * it produced; an assignment change also names the one Product it classified or unclassified and the
 * tenant assignment revision. The notice is a signal to reread Current Catalog truth, never that truth.
 */
export const OutboxPayloadSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  changeKind: Schema.Literals([
    'CREATED',
    'MOVED',
    'RENAMED',
    'RETIRED',
    'REACTIVATED',
    'ASSIGNMENT_ADDED',
    'ASSIGNMENT_REMOVED',
  ]),
  productRef: Schema.optionalKey(ProductRefSchema),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tenantId: ProductCategoryRefSchema.fields.tenantId,
}).check(
  Schema.makeFilter(({ categoryRef, changeKind, productRef, tenantId }) =>
    categoryRef.tenantId === tenantId &&
    (productRef === undefined ? !isAssignmentChange(changeKind) : isAssignmentChange(changeKind)) &&
    (productRef === undefined || productRef.tenantId === tenantId)
      ? undefined
      : 'Category event must name its Tenant Category, and exactly an assignment change names its Tenant Product',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-category-changed.v2' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
