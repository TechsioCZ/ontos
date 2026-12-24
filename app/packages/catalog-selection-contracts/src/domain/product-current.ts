import { DateTime, Option, Schema, SchemaGetter } from 'effect';
import { ProductRefSchema } from '../resources/product.ts';
import { VariantRefSchema } from '../resources/variant.ts';

export const ProductLifecycleSchema = Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED']);
export type ProductLifecycle = typeof ProductLifecycleSchema.Type;

export const ProductVariantLifecycleSchema = Schema.Literals(['WORK_IN_PROGRESS', 'ACTIVE', 'RETIRED']);
export type ProductVariantLifecycle = typeof ProductVariantLifecycleSchema.Type;

export const ProductNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(240));
export const ProductDescriptionSchema = Schema.Trim.check(Schema.isMaxLength(4000));
export const ProductRevisionSchema = Schema.Finite.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }),
);

const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const ProductVariantIdSchema = checkedUuid.pipe(
  Schema.brand('CatalogProductVariantId'),
  Schema.decodeTo(checkedUuid),
);

export const ProductInstantSchema = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u),
  Schema.makeFilter((value) => {
    const parsed = DateTime.make(value);
    const canonicalInput = value.length === 20 ? value.replace(/Z$/u, '.000Z') : value;
    return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === canonicalInput
      ? undefined
      : 'Expected a canonical UTC timestamp';
  }),
).pipe(
  Schema.decode({
    decode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
    encode: SchemaGetter.dateTimeUtcFromInput<string>().pipe(SchemaGetter.map(DateTime.formatIso)),
  }),
);

export const ProductVariantSchema = Schema.Struct({
  lifecycle: ProductVariantLifecycleSchema,
  productRef: ProductRefSchema,
  variantId: ProductVariantIdSchema,
  variantRef: VariantRefSchema,
});
export type ProductVariant = typeof ProductVariantSchema.Type;

/**
 * The foundation deliberately models a Variant only as a stable work-in-progress
 * realization. Variant axes, SKU, packages, configurations, and sets are added by
 * their owning downstream slices without changing Product identity.
 */
const productFactFields = {
  createdAt: ProductInstantSchema,
  description: Schema.optionalKey(ProductDescriptionSchema),
  lifecycle: ProductLifecycleSchema,
  name: Schema.optionalKey(ProductNameSchema),
  productRef: ProductRefSchema,
  revision: ProductRevisionSchema,
  updatedAt: ProductInstantSchema,
  variants: Schema.Array(ProductVariantSchema).check(Schema.isMinLength(1)),
};

const variantsRetainTheirProduct = ({
  productRef,
  variants,
}: {
  readonly productRef: typeof ProductRefSchema.Type;
  readonly variants: readonly ProductVariant[];
}) =>
  variants.every(
    ({ productRef: owner, variantId, variantRef }) =>
      owner.resourceId === productRef.resourceId &&
      owner.tenantId === productRef.tenantId &&
      variantRef.tenantId === productRef.tenantId &&
      variantId === variantRef.resourceId,
  )
    ? undefined
    : 'Every Variant must retain its Product owner, Tenant, and stable Variant identity';

/** A Product as its own rows state it. Its readiness is a separate, assessed fact. */
export const ProductFactsSchema = Schema.Struct(productFactFields).check(Schema.makeFilter(variantsRetainTheirProduct));
export type ProductFacts = typeof ProductFactsSchema.Type;

export const ProductSchema = Schema.Struct({ catalogReady: Schema.Boolean, ...productFactFields }).check(
  Schema.makeFilter(variantsRetainTheirProduct),
);
export type Product = typeof ProductSchema.Type;

/** Stored language value, not an entity identifier; preserve historical spelling without normalization. */
export const StoredCatalogLocaleSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.isTrimmed(),
);
export type StoredCatalogLocale = typeof StoredCatalogLocaleSchema.Type;
