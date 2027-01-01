import { Schema } from 'effect';
import {
  MinorAmountSchema,
  ProductIdSchema,
  ProductSchema,
  ProductVariantSchema,
  VariantIdSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { ImportImageUrlSchema } from './import-image-url.ts';

// Only storefront content crosses this boundary. In particular no price history, actors, provenance,
// stock observations, source linkage, or raw gallery/variant records can be written back by an importer.
const product = ProductSchema.fields;
const variant = ProductVariantSchema.fields;
const variantContent = {
  active: variant.active,
  description: variant.description,
  localized: variant.localized,
  weightGrams: variant.weightGrams,
};
export const NativeNewVariantSchema = Schema.Struct({
  ...variantContent,
  attributes: variant.attributes,
  name: variant.name,
  priceMinor: MinorAmountSchema,
  sku: product.sku,
});
export const NativeNewVariantsSchema = Schema.NonEmptyArray(NativeNewVariantSchema).check(Schema.isMaxLength(1000));
const variantEdit = Schema.Struct({
  ...variantContent,
  attributes: Schema.optionalKey(variant.attributes),
  id: VariantIdSchema.check(Schema.isTrimmed()),
  name: Schema.optionalKey(variant.name),
}).check(Schema.makeFilter((edit) => Object.keys(edit).length > 1 || 'Supply a variant change'));

/** The storefront content a native import may create, edit and read back. */
export const NativeProductContentSchema = Schema.Struct({
  brand: product.brand,
  description: product.description,
  imageAlt: product.imageAlt,
  isAction: product.isAction,
  isNew: product.isNew,
  isRecommended: product.isRecommended,
  isSale: product.isSale,
  localized: product.localized,
  published: product.published,
  seoDescription: product.seoDescription,
  seoTitle: product.seoTitle,
  shortDescription: product.shortDescription,
  slug: product.slug,
  stockTracked: product.stockTracked,
});
export const NativeProductPatchSchema = Schema.Struct({
  ...NativeProductContentSchema.fields,
  active: Schema.optionalKey(product.active),
  addVariants: Schema.optionalKey(NativeNewVariantsSchema),
  category: Schema.optionalKey(product.category),
  categoryId: product.categoryId,
  images: Schema.optionalKey(Schema.Array(ImportImageUrlSchema).check(Schema.isMaxLength(20))),
  lowStockThreshold: Schema.optionalKey(product.lowStockThreshold),
  name: Schema.optionalKey(product.name),
  taxClassificationCode: Schema.optionalKey(product.taxClassificationCode),
  unit: Schema.optionalKey(product.unit),
  variants: Schema.optionalKey(Schema.NonEmptyArray(variantEdit).check(Schema.isMaxLength(1000))),
}).check(Schema.makeFilter((patch) => Object.keys(patch).length > 0 || 'Supply a product change'));
export const UpdateNativeProductCommandSchema = Schema.TaggedStruct('UpdateNativeProduct', {
  expectedUpdatedAt: Schema.DateTimeUtcFromString,
  id: ProductIdSchema.check(Schema.isTrimmed()),
  patch: NativeProductPatchSchema,
  /** Migration only: a filled SEO title or description is otherwise refused, never replaced. */
  replaceSeo: Schema.optionalKey(Schema.Literal(true)),
});

export const NativeProductLookupSchema = Schema.Struct({
  productId: Schema.optionalKey(ProductIdSchema.check(Schema.isTrimmed())),
  sku: Schema.optionalKey(Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(64))),
}).check(
  Schema.makeFilter(
    ({ productId, sku }) => (productId === undefined) !== (sku === undefined) || 'Supply exactly one productId or sku',
  ),
);
export const NativeProductViewSchema = Schema.Struct({
  ...NativeProductContentSchema.fields,
  active: product.active,
  archived: Schema.Boolean,
  category: product.category,
  categoryId: product.categoryId,
  currentPriceMinor: product.currentPriceMinor,
  id: product.id,
  images: product.images,
  lowStockThreshold: product.lowStockThreshold,
  name: product.name,
  sku: product.sku,
  taxClassificationCode: product.taxClassificationCode,
  unit: product.unit,
  updatedAt: product.updatedAt,
  variants: Schema.Struct({
    ...variantContent,
    attributes: variant.attributes,
    id: variant.id,
    name: variant.name,
    priceMinor: variant.priceMinor,
    sku: variant.sku,
  }).pipe(Schema.Array, Schema.optionalKey),
});
