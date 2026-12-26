/**
 * What TAX itself learned from the owners of the foreign facts of a prospective purchase Tax (#892, E29), as closed
 * vocabularies: Catalog's tax category of a selection and Core's registration country of the seller. A caller states none.
 */
import { Schema } from 'effect';

/** What Catalog stated for one selection, or why TAX has no category for it. */
export const CatalogTaxCategoryStatedSchema = Schema.TaggedStruct('STATED', {
  category: Schema.String,
  factRef: Schema.String,
  factRevisionRef: Schema.String,
});

/** Catalog states none, states several, or cannot conclude one: TAX never picks or defaults a category. */
export const CatalogTaxCategoryNotStatedSchema = Schema.TaggedStruct('NOT_STATED', {});

/** Catalog could not be asked, refused, or answered about another selection: retry may change it. */
export const CatalogTaxCategoryUnavailableSchema = Schema.TaggedStruct('UNAVAILABLE', {});

export const CatalogTaxCategoryAnswerSchema = Schema.Union([
  CatalogTaxCategoryStatedSchema,
  CatalogTaxCategoryNotStatedSchema,
  CatalogTaxCategoryUnavailableSchema,
]);
export type CatalogTaxCategoryAnswer = typeof CatalogTaxCategoryAnswerSchema.Type;

export const SellerPlaceResolvedSchema = Schema.TaggedStruct('RESOLVED', {
  countryCode: Schema.String,
  evidenceRef: Schema.String,
});

/** Core knows no such Legal Entity in the Tenant. */
export const SellerPlaceNotFoundSchema = Schema.TaggedStruct('NOT_FOUND', {});
export const SellerPlaceUnavailableSchema = Schema.TaggedStruct('UNAVAILABLE', {});

export const SellerPlaceAnswerSchema = Schema.Union([
  SellerPlaceResolvedSchema,
  SellerPlaceNotFoundSchema,
  SellerPlaceUnavailableSchema,
]);
export type SellerPlaceAnswer = typeof SellerPlaceAnswerSchema.Type;
