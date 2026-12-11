import { Schema } from 'effect';
import {
  ProductRelationshipEffectivePeriodSchema,
  ProductRelationshipEndpointSchema,
  ProductRelationshipTypeSchema,
} from '../domain/notice-event-fields.ts';

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const RelationshipIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogProductRelationshipId'),
  Schema.decodeTo(checkedUuid),
);
const TenantIdSchema = checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid));

export const OutboxPayloadSchema = Schema.Struct({
  changeKind: Schema.Literals(['CREATED', 'CORRECTED', 'ENDED']),
  effectivePeriod: ProductRelationshipEffectivePeriodSchema,
  relationshipId: RelationshipIdSchema,
  revision: Schema.Int,
  source: ProductRelationshipEndpointSchema,
  target: ProductRelationshipEndpointSchema,
  tenantId: TenantIdSchema,
  type: ProductRelationshipTypeSchema,
}).check(
  Schema.makeFilter(({ source, target, tenantId }) =>
    source.tenantId === tenantId && target.tenantId === tenantId
      ? undefined
      : 'Relationship event endpoints must share the event Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-relationship-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
