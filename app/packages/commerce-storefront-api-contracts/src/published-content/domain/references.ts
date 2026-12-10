import { Schema } from 'effect';

/*
 * The Catalog, Core Media and Storefront Registry identities a published text names, declared here with the shape the
 * public contract has always carried. This package owns them: a change in those owners' schemas never changes the REST
 * contract, and `tests/unit/content-owner-compatibility.test.ts` in the vertical fails when an owner stops being
 * accepted.
 */

const catalogModule = Schema.Literal('commerce.catalog');
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());

/** Public, tenant-qualified identity of a Catalog-owned resource. */
export const CatalogResourceRefSchema = Schema.Struct({
  moduleId: catalogModule,
  resourceId: checkedUuid.pipe(Schema.brand('CatalogRevisionResourceId'), Schema.decodeTo(checkedUuid)),
  resourceType: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(160),
    Schema.isPattern(/^commerce\.catalog\.[a-z0-9][a-z0-9.-]*$/u),
    Schema.isTrimmed(),
  ).pipe(Schema.brand('CatalogRevisionResourceType'), Schema.decodeTo(Schema.String)),
  tenantId: checkedUuid.pipe(Schema.brand('CatalogRevisionTenantId'), Schema.decodeTo(checkedUuid)),
});

export const ProductRefSchema = Schema.Struct({
  moduleId: catalogModule,
  resourceId: checkedUuid.pipe(Schema.brand('CatalogProductResourceId'), Schema.decodeTo(checkedUuid)),
  resourceType: Schema.Literal('commerce.catalog.product'),
  tenantId: checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid)),
});

export const VariantRefSchema = Schema.Struct({
  moduleId: catalogModule,
  resourceId: checkedUuid.pipe(Schema.brand('CatalogVariantResourceId'), Schema.decodeTo(checkedUuid)),
  resourceType: Schema.Literal('commerce.catalog.variant'),
  tenantId: checkedUuid.pipe(Schema.brand('CatalogTenantId'), Schema.decodeTo(checkedUuid)),
});

/** A Core Media asset by identity only. */
export const MediaAssetRefSchema = Schema.Struct({
  moduleId: Schema.Literal('core.media'),
  resourceId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('MediaAssetId'))),
  resourceType: Schema.Literal('core.media.asset'),
  tenantId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'))),
});

export const StorefrontApplicationIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.isTrimmed(),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
).pipe(Schema.brand('StorefrontApplicationId'));
export const StorefrontChannelSchema = Schema.Literals(['B2C', 'B2B']);
