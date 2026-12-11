import { Schema } from 'effect';
import { ProductInstantSchema, StoredCatalogLocaleSchema } from './product-current.ts';
import { ProductRefSchema } from '../resources/product.ts';
import { VariantRefSchema } from '../resources/variant.ts';

const ConfigurationKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const ProductActionInvocationIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogProductActionInvocationId'),
  Schema.decodeTo(checkedUuid),
);

/** New external locale input must use canonical spelling before any owner write. */
export const CatalogLocaleSchema = StoredCatalogLocaleSchema.check(
  Schema.makeFilter((locale) => {
    try {
      return Intl.getCanonicalLocales(locale)[0] === locale || 'A Catalog locale must be a canonical locale tag';
    } catch {
      return 'A Catalog locale must be a canonical locale tag';
    }
  }),
);
/** The meaning is closed; a note cannot introduce an unreviewed relationship type. */
export const ProductRelationshipTypeSchema = Schema.Literals(['ACCESSORY_FOR', 'RELATED_PRODUCT', 'SUCCESSOR']);

/** Either endpoint names a stable, Tenant-qualified Catalog resource, never a SKU or selection. */
export const ProductRelationshipEndpointSchema = Schema.Union([ProductRefSchema, VariantRefSchema]);
export type ProductRelationshipEndpoint = typeof ProductRelationshipEndpointSchema.Type;

/** Unknown historical boundaries remain absent. The end, when known, is exclusive. */
export const ProductRelationshipEffectivePeriodSchema = Schema.Struct({
  effectiveFrom: Schema.optionalKey(ProductInstantSchema),
  effectiveTo: Schema.optionalKey(ProductInstantSchema),
}).check(
  Schema.makeFilter(({ effectiveFrom, effectiveTo }) =>
    effectiveFrom === undefined || effectiveTo === undefined || effectiveFrom < effectiveTo
      ? undefined
      : 'Effective end must be after effective start',
  ),
);

export const CatalogSourceFactKeySchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isTrimmed(),
).pipe(Schema.brand('CatalogSourceFactKey'), Schema.decodeTo(Schema.String));
export const CatalogSourceTargetIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogSourceTargetId'),
  Schema.decodeTo(checkedUuid),
);
export const CatalogSourceTargetKindSchema = Schema.Literals(['PRODUCT', 'VARIANT', 'PACKAGE_DEFINITION']);
export const CatalogSourceTenantIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogSourceTenantId'),
  Schema.decodeTo(checkedUuid),
);
export const CatalogSourceAssertionIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogSourceAssertionId'),
  Schema.decodeTo(checkedUuid),
);
export const CatalogSourceIssuerSystemIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
).pipe(Schema.brand('CatalogSourceIssuerSystemId'), Schema.decodeTo(Schema.String));
export const CatalogSourceRecordIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
).pipe(Schema.brand('CatalogSourceRecordId'), Schema.decodeTo(Schema.String));
export const ConfigurationDefinitionId = ConfigurationKey.pipe(Schema.brand('CatalogConfigurationDefinitionId'));
export const ConfigurationProductId = ConfigurationKey.pipe(Schema.brand('CatalogConfigurationProductId'));
export const PRODUCT_CONFIGURATION_DEFINITION_RESOURCE_TYPE = 'commerce.catalog.configuration-definition' as const;
