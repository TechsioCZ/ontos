import { CatalogResourceRefSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { Effect, Option, Schema } from 'effect';

import { isCanonicalReference } from './identity.ts';

/** Content takes Catalog references as stored identities; it never calls Catalog to verify them. */
export const CatalogProductRefSchema = ProductRefSchema.check(isCanonicalReference);
export const CatalogVariantRefSchema = VariantRefSchema.check(isCanonicalReference);

/** Catalog publishes no Product Category reference of its own here, so its general reference is narrowed. */
export const ProductCategoryRefSchema = Schema.Struct({
  ...CatalogResourceRefSchema.fields,
  resourceType: Schema.Literal('commerce.catalog.product-category'),
}).check(isCanonicalReference);
export type ProductCategoryRef = typeof ProductCategoryRefSchema.Type;

/** The Product, Variant or Product Category a text is about. */
export const ProductSubjectSchema = Schema.Union([
  CatalogProductRefSchema,
  CatalogVariantRefSchema,
  ProductCategoryRefSchema,
]);
export type ProductSubject = typeof ProductSubjectSchema.Type;

/**
 * The stored `resourceType|resourceId` of a subject: one of the subject types and a lower-case UUID. No subject is the
 * empty key, and the Tenant is the row's own. A key is also a read filter, so nothing else reaches storage.
 */
export const SubjectKeySchema = Schema.String.check(
  Schema.isPattern(
    /^(?:commerce\.catalog\.(?:product|variant|product-category)\|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/u,
  ),
).pipe(Schema.brand('ContentSubjectKey'));
export type SubjectKey = typeof SubjectKeySchema.Type;

export const subjectKeyOf = (subject: ProductSubject | undefined): SubjectKey =>
  SubjectKeySchema.make(subject === undefined ? '' : `${subject.resourceType}|${subject.resourceId}`);

const decodeSubject = Schema.decodeUnknownEffect(ProductSubjectSchema);

export const subjectOfKey = (
  tenantId: string,
  subjectKey: string,
): Effect.Effect<Option.Option<ProductSubject>, Schema.SchemaError> => {
  if (subjectKey === '') {
    return Effect.succeedNone;
  }
  const [resourceType, ...resourceId] = subjectKey.split('|');
  return decodeSubject({
    moduleId: 'commerce.catalog',
    resourceId: resourceId.join('|'),
    resourceType,
    tenantId,
  }).pipe(Effect.map(Option.some));
};
