import { Schema } from 'effect';
import { ProductLifecycleSchema, ProductRevisionSchema } from '../domain/product-current.ts';
import { ProductRefSchema } from '../resources/product.ts';

export const OutboxPayloadSchema = Schema.Struct({
  changeKind: Schema.Literals(['ACTIVATED', 'RETIRED']),
  lifecycle: ProductLifecycleSchema,
  productRef: ProductRefSchema,
  revision: ProductRevisionSchema,
  tenantId: ProductRefSchema.fields.tenantId,
}).check(
  Schema.makeFilter(({ changeKind, lifecycle, productRef, tenantId }) =>
    productRef.tenantId === tenantId &&
    ((changeKind === 'ACTIVATED' && lifecycle === 'ACTIVE') || (changeKind === 'RETIRED' && lifecycle === 'RETIRED'))
      ? undefined
      : 'Lifecycle event must describe the resulting Product state in its Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-lifecycle-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
