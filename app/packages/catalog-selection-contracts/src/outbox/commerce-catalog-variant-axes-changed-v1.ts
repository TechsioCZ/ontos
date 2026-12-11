import { Schema } from 'effect';
import { CatalogRevisionNumberSchema } from '../domain/catalog-resource-reference.ts';
import { ProductRefSchema } from '../resources/product.ts';

export const OutboxPayloadSchema = Schema.Struct({
  axisRevision: CatalogRevisionNumberSchema,
  productRef: ProductRefSchema,
  tenantId: ProductRefSchema.fields.tenantId,
}).check(
  Schema.makeFilter(({ productRef, tenantId }) =>
    productRef.tenantId === tenantId ? undefined : 'Variant-axis event Product must belong to the event Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.variant-axes-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
