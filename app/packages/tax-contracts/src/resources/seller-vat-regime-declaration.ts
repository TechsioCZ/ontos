import { Schema } from 'effect';

const ResourceIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('ResourceId'),
  Schema.decodeTo(Schema.String),
);
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('TenantId'),
  Schema.decodeTo(Schema.String),
);

export const SellerVatRegimeDeclarationRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.tax'),
  resourceId: ResourceIdSchema,
  resourceType: Schema.Literal('commerce.tax.seller-vat-regime-declaration'),
  tenantId: TenantIdSchema,
});
export type SellerVatRegimeDeclarationRef = typeof SellerVatRegimeDeclarationRefSchema.Type;
