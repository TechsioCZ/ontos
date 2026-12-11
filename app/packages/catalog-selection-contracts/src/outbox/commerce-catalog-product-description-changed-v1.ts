import { Schema } from 'effect';

import { CatalogLocaleSchema } from '../domain/notice-event-fields.ts';
import { ProductRefSchema } from '../resources/product.ts';

const LocalizedFactsRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const OutboxPayloadSchema = Schema.Struct({
  locale: CatalogLocaleSchema,
  productRef: ProductRefSchema,
  revision: LocalizedFactsRevisionSchema,
  tenantId: ProductRefSchema.fields.tenantId,
}).check(
  Schema.makeFilter(({ productRef, tenantId }) =>
    productRef.tenantId === tenantId ? undefined : 'Product description event Product must belong to the event Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-description-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
