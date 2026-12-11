import { Schema } from 'effect';

import { ProductUnitRefSchema } from '../resources/product-unit.ts';

export const OutboxPayloadSchema = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  tenantId: ProductUnitRefSchema.fields.tenantId,
  unit: ProductUnitRefSchema,
}).check(
  Schema.makeFilter(({ tenantId, unit }) =>
    unit.tenantId === tenantId ? undefined : 'Product Unit event subject must belong to the event Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-unit-revised.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
