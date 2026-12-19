import { Schema } from 'effect';

const ResourceIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('CommerceMarketStorefrontAssociationResourceId'),
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
);
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CommerceMarketStorefrontAssociationTenantId'),
  Schema.decodeTo(Schema.String.check(Schema.isUUID())),
);

export const StorefrontAssociationRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.market-catalog'),
  resourceId: ResourceIdSchema,
  resourceType: Schema.Literal('commerce.market-catalog.storefront-association'),
  tenantId: TenantIdSchema,
});
export type StorefrontAssociationRef = typeof StorefrontAssociationRefSchema.Type;
