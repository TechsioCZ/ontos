import { Schema } from 'effect';

const Uuid = Schema.String.check(Schema.isUUID());
const ProductIdSchema = Uuid.pipe(Schema.brand('CatalogSellableProductId'), Schema.decodeTo(Uuid));
const VariantIdSchema = Uuid.pipe(Schema.brand('CatalogSellableVariantId'), Schema.decodeTo(Uuid));
const UnitIdSchema = Uuid.pipe(Schema.brand('CatalogSellableUnitId'), Schema.decodeTo(Uuid));

/** One current localized name of a Variant. */
export const CatalogSellableStaffNameSchema = Schema.Struct({ locale: Schema.String, name: Schema.String });

/**
 * One Variant or Package Definition as its governed staff detail read opens it: its Product and Variant, its lifecycle,
 * its current localized names (a Variant's own) or its content (a Package Definition's amount of its Product Unit), the
 * commercial codes that currently name exactly it (the current SKU and the confirmed GTINs), and the revision of its
 * staff entry. OntOS Search indexes exactly these facts; the record's identity is the reference the read was asked for.
 */
export const CatalogSellableStaffRecordSchema = Schema.Struct({
  content: Schema.optionalKey(Schema.Struct({ amount: Schema.String, unitId: UnitIdSchema })),
  gtins: Schema.Array(Schema.String),
  lifecycleState: Schema.String,
  names: Schema.Array(CatalogSellableStaffNameSchema),
  productId: ProductIdSchema,
  revision: Schema.String,
  skus: Schema.Array(Schema.String),
  variantId: VariantIdSchema,
});
export type CatalogSellableStaffRecord = typeof CatalogSellableStaffRecordSchema.Type;
