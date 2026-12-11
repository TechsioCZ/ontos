import { Schema } from 'effect';
import {
  ConfigurationDefinitionId as DefinitionId,
  ConfigurationProductId as ProductId,
  PRODUCT_CONFIGURATION_DEFINITION_RESOURCE_TYPE,
} from '../domain/notice-event-fields.ts';
import { ProductRefSchema as CatalogProductRefSchema } from '../resources/product.ts';

// Publication uses the stable ID domain accepted by the owning Action and persistence.
const MODULE_ID = 'commerce.catalog';
const TenantId = CatalogProductRefSchema.fields.tenantId;
const ConfigurationDefinitionRefSchema = Schema.Struct({
  moduleId: Schema.Literal(MODULE_ID),
  resourceId: DefinitionId,
  resourceType: Schema.Literal(PRODUCT_CONFIGURATION_DEFINITION_RESOURCE_TYPE),
  tenantId: TenantId,
});
const ProductRefSchema = Schema.Struct({
  moduleId: Schema.Literal(MODULE_ID),
  resourceId: ProductId,
  resourceType: Schema.Literal('commerce.catalog.product'),
  tenantId: TenantId,
});

export const OutboxPayloadSchema = Schema.Struct({
  definitionRef: ConfigurationDefinitionRefSchema,
  productRef: ProductRefSchema,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  tenantId: TenantId,
}).check(
  Schema.makeFilter(({ definitionRef, productRef, tenantId }) =>
    definitionRef.tenantId === tenantId && productRef.tenantId === tenantId
      ? undefined
      : 'Configuration publication and owning Product must belong to the event Tenant',
  ),
);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.catalog.product-configuration-published.v1' as const;
export const outboxProducerModuleKey = 'commerce.catalog' as const;
