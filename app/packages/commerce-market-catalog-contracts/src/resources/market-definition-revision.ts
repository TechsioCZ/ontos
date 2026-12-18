import { Schema } from 'effect';

const ResourceIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('CommerceMarketDefinitionRevisionResourceId'),
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
);
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CommerceMarketDefinitionRevisionTenantId'),
  Schema.decodeTo(Schema.String.check(Schema.isUUID())),
);

export const MarketDefinitionRevisionRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.market-catalog'),
  resourceId: ResourceIdSchema,
  resourceType: Schema.Literal('commerce.market-catalog.market-definition-revision'),
  tenantId: TenantIdSchema,
});
export type MarketDefinitionRevisionRef = typeof MarketDefinitionRevisionRefSchema.Type;
