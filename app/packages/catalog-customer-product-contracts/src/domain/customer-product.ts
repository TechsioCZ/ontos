import { Schema } from 'effect';

/** The Catalog Product `resourceId`. Callers never receive or send a ResourceRef. */
export const CustomerProductIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerProductId'),
);
export type CustomerProductId = typeof CustomerProductIdSchema.Type;

/** The Catalog Variant `resourceId`. */
export const CustomerVariantIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerVariantId'),
);
export type CustomerVariantId = typeof CustomerVariantIdSchema.Type;

/** The Catalog Product Unit `resourceId`. */
export const CustomerUnitIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerUnitId'),
);
export type CustomerUnitId = typeof CustomerUnitIdSchema.Type;

/** The `resourceId` of the Catalog Attribute Definition a Product uses as one of its Variant Axes. */
export const CustomerVariantAxisIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerVariantAxisId'),
);
export type CustomerVariantAxisId = typeof CustomerVariantAxisIdSchema.Type;

/** The Catalog Controlled Attribute Value `resourceId`. */
export const CustomerAttributeValueIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerAttributeValueId'),
);
export type CustomerAttributeValueId = typeof CustomerAttributeValueIdSchema.Type;

/** The Catalog measurement Unit `resourceId` a Variant Axis value is bound to for display. */
export const CustomerMeasurementUnitIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerMeasurementUnitId'),
);
export type CustomerMeasurementUnitId = typeof CustomerMeasurementUnitIdSchema.Type;

/** The Catalog Package Definition `resourceId` of a Package Option. */
export const CustomerPackageDefinitionIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerPackageDefinitionId'),
);
export type CustomerPackageDefinitionId = typeof CustomerPackageDefinitionIdSchema.Type;

/** The id the Catalog gives one content revision of a Package Option, as its publication read issues it. */
export const CustomerContentRevisionIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogCustomerContentRevisionId'),
);

/** Matched exactly against stored Catalog locales; no fallback language is ever substituted. */
export const CustomerProductLocaleSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.isTrimmed(),
);

const customerTextSchema = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isTrimmed());

/** The customer-safe fields of a Product whose Catalog name exists in the requested locale. */
export const translatedCustomerProductFields = {
  description: Schema.optionalKey(customerTextSchema(4000)),
  locale: CustomerProductLocaleSchema,
  name: customerTextSchema(240),
  productId: CustomerProductIdSchema,
  translationStatus: Schema.Literal('PRESENT'),
};

/** `locale` is the requested locale; the missing translation is never filled from another one. */
export const untranslatedCustomerProductFields = {
  locale: CustomerProductLocaleSchema,
  productId: CustomerProductIdSchema,
  translationStatus: Schema.Literal('MISSING_TRANSLATION'),
};
