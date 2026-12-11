import { Schema } from 'effect';

export const NonEmptyTextSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const ResourceIdSchema = NonEmptyTextSchema.pipe(Schema.brand('AssortmentResourceId'));
const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('AssortmentTenantId'));
export const AssortmentTenantIdSchema = TenantIdSchema;
export type AssortmentTenantId = typeof TenantIdSchema.Type;
const OwnerModuleIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
  Schema.isMaxLength(200),
).pipe(Schema.brand('AssortmentOwnerModuleId'));
export const AssortmentOwnerModuleIdSchema = OwnerModuleIdSchema;
export type AssortmentOwnerModuleId = typeof OwnerModuleIdSchema.Type;
const ResourceTypeSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
  Schema.isMaxLength(300),
);

/** A ResourceRef always carries its owner module and resource type. */
export const AssortmentOwnerResourceRefSchema = Schema.Struct({
  moduleId: OwnerModuleIdSchema,
  resourceId: ResourceIdSchema,
  resourceType: ResourceTypeSchema,
  tenantId: TenantIdSchema,
});
export type AssortmentOwnerResourceRef = typeof AssortmentOwnerResourceRefSchema.Type;
