import { Schema } from 'effect';

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const ResourceIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogPackageDefinitionResourceId'),
  Schema.decodeTo(checkedUuid),
);
const TenantIdSchema = checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid));

export const PackageDefinitionRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.catalog'),
  resourceId: ResourceIdSchema,
  resourceType: Schema.Literal('commerce.catalog.package-definition'),
  tenantId: TenantIdSchema,
});
export type PackageDefinitionRef = typeof PackageDefinitionRefSchema.Type;
