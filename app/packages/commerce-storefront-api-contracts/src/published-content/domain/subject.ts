import { Schema } from 'effect';

import { isCanonicalReference } from './identity.ts';
import { CatalogResourceRefSchema, ProductRefSchema, VariantRefSchema } from './references.ts';

/** Content takes Catalog references as stored identities; it never calls Catalog to verify them. */
export const CatalogProductRefSchema = ProductRefSchema.check(isCanonicalReference);
export const CatalogVariantRefSchema = VariantRefSchema.check(isCanonicalReference);

/** Catalog publishes no Product Category reference of its own here, so its general reference is narrowed. */
export const ProductCategoryRefSchema = Schema.Struct({
  ...CatalogResourceRefSchema.fields,
  resourceType: Schema.Literal('commerce.catalog.product-category'),
}).check(isCanonicalReference);

/** The Product, Variant or Product Category a text is about. */
export const ProductSubjectSchema = Schema.Union([
  CatalogProductRefSchema,
  CatalogVariantRefSchema,
  ProductCategoryRefSchema,
]);

/**
 * The stored `resourceType|resourceId` of a subject: one of the subject types and a lower-case UUID. No subject is the
 * empty key, and the Tenant is the row's own. A key is also a read filter, so nothing else reaches storage.
 */
export const SubjectKeySchema = Schema.String.check(
  Schema.isPattern(
    /^(?:commerce\.catalog\.(?:product|variant|product-category)\|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/u,
  ),
).pipe(Schema.brand('ContentSubjectKey'));
