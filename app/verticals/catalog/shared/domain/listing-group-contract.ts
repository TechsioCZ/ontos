import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { Schema } from 'effect';
import { CatalogMediaAssignmentIdSchema } from './catalog-media-assignment.ts';
import { CatalogLocaleSchema } from './product-descriptive-facts.ts';
import { ProductNameSchema, ProductReasonSchema } from './product.ts';

// A lookup key, not a public path. Only Storefront Registry may bind an address.
export const ListingSlugSchema = Schema.String.check(
  Schema.isMaxLength(240),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
);
const key = Schema.String.check(Schema.isMaxLength(120), Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u));
export const ListingIdSchema = key.pipe(Schema.brand('CatalogListingId'), Schema.decodeTo(key));
export const ListingSelectionSchema = Schema.Struct({
  productId: ProductRefSchema.fields.resourceId.check(Schema.isLowercased()),
  variantId: VariantRefSchema.fields.resourceId.check(Schema.isLowercased()),
});
const member = Schema.Struct({
  ...ListingSelectionSchema.fields,
  imageAssignmentIds: Schema.Array(CatalogMediaAssignmentIdSchema).check(Schema.isMaxLength(12), Schema.isUnique()),
  memberId: ListingIdSchema,
});
const members = Schema.Array(member).check(
  Schema.isMaxLength(400),
  Schema.makeFilter(
    (rows) =>
      (new Set(rows.map((row) => row.memberId)).size === rows.length &&
        new Set(rows.map((row) => row.variantId)).size === rows.length) ||
      'Duplicate listing member or Variant',
  ),
);
const localized = Schema.Array(
  Schema.Struct({ locale: CatalogLocaleSchema, name: ProductNameSchema, slug: ListingSlugSchema }),
).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(32),
  Schema.makeFilter(
    (rows) => new Set(rows.map((row) => row.locale)).size === rows.length || 'Duplicate listing locale',
  ),
);
const presentation = {
  categoryIds: Schema.Array(ProductCategoryRefSchema.fields.resourceId.check(Schema.isLowercased())).check(
    Schema.isUnique(),
    Schema.isMaxLength(24),
  ),
  localized,
  members,
};
const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const ListingGroupSchema = Schema.Struct({
  ...presentation,
  groupId: ListingIdSchema,
  retired: Schema.Boolean,
  revision,
});
export type ListingGroup = typeof ListingGroupSchema.Type;
const basis = { groupId: ListingIdSchema, reason: ProductReasonSchema };
export const ManageListingGroupPayloadSchema = Schema.Union([
  Schema.Struct({
    ...basis,
    ...presentation,
    expectedRevision: Schema.Literal(0),
    operation: Schema.Literal('CREATE'),
  }),
  Schema.Struct({ ...basis, ...presentation, expectedRevision: revision, operation: Schema.Literal('CHANGE') }),
  Schema.Struct({ ...basis, expectedRevision: revision, members, operation: Schema.Literal('SET_MEMBERS') }),
  Schema.Struct({ ...basis, expectedRevision: revision, operation: Schema.Literal('RETIRE') }),
]);
export type ManageListingGroupPayload = typeof ManageListingGroupPayloadSchema.Type;
export const ManageListingGroupResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  groupId: ListingIdSchema,
  retired: Schema.Boolean,
  revision,
});
