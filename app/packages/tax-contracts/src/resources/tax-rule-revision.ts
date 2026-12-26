import { Schema } from 'effect';

const ResourceIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('ResourceId'),
  Schema.decodeTo(Schema.String),
);
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('TenantId'),
  Schema.decodeTo(Schema.String),
);

export const TaxRuleRevisionRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.tax'),
  resourceId: ResourceIdSchema,
  resourceType: Schema.Literal('commerce.tax.tax-rule-revision'),
  tenantId: TenantIdSchema,
});
export type TaxRuleRevisionRef = typeof TaxRuleRevisionRefSchema.Type;
