import { Schema } from 'effect';
import { CreateProductPayloadSchema } from './create-product.ts';

import { ProductEvidenceReferenceSchema, ProductReasonSchema } from '../domain/product.ts';
import { CatalogSourceRevisionSchema } from '../domain/catalog-source-correlation.ts';
import { CatalogLocaleSchema } from '../domain/product-descriptive-facts.ts';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';

const RevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const FactualNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(240));
const FactualDescriptionSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(4000));
const FactsSchema = Schema.Struct({
  description: Schema.optionalKey(FactualDescriptionSchema),
  name: Schema.optionalKey(FactualNameSchema),
}).check(
  Schema.makeFilter(({ description, name }) =>
    name === undefined && description === undefined ? 'At least one factual text value is required' : undefined,
  ),
);
const FactualShortDescriptionSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const ProductFactsSchema = Schema.Struct({
  ...FactsSchema.fields,
  shortDescription: Schema.optionalKey(FactualShortDescriptionSchema),
}).check(
  Schema.makeFilter(({ description, name }) =>
    name === undefined && description === undefined ? 'At least one factual text value is required' : undefined,
  ),
);
const ChangeFields = {
  evidenceRefs: Schema.Array(ProductEvidenceReferenceSchema),
  expectedRevision: RevisionSchema,
  locale: CatalogLocaleSchema,
  reason: ProductReasonSchema,
};
/** A source states a text it has not read as its own current one; everyone else names the revision they read. */
const SetFields = {
  ...ChangeFields,
  expectedRevision: Schema.Union([RevisionSchema, CatalogSourceRevisionSchema]),
};

export const SetProductLocalizedFactsPayloadSchema = Schema.Struct({
  ...SetFields,
  facts: ProductFactsSchema,
  productRef: ProductRefSchema,
  sourceProduct: Schema.optionalKey(CreateProductPayloadSchema),
});
export type SetProductLocalizedFactsPayload = typeof SetProductLocalizedFactsPayloadSchema.Type;
export const RemoveProductLocalizedFactsPayloadSchema = Schema.Struct({
  ...ChangeFields,
  productRef: ProductRefSchema,
});
export type RemoveProductLocalizedFactsPayload = typeof RemoveProductLocalizedFactsPayloadSchema.Type;
export const SetVariantLocalizedFactsPayloadSchema = Schema.Struct({
  ...SetFields,
  facts: FactsSchema,
  productRef: ProductRefSchema,
  variantRef: VariantRefSchema,
});
export type SetVariantLocalizedFactsPayload = typeof SetVariantLocalizedFactsPayloadSchema.Type;
export const RemoveVariantLocalizedFactsPayloadSchema = Schema.Struct({
  ...ChangeFields,
  productRef: ProductRefSchema,
  variantRef: VariantRefSchema,
});
export type RemoveVariantLocalizedFactsPayload = typeof RemoveVariantLocalizedFactsPayloadSchema.Type;

export const LocalizedFactsChangeResultSchema = Schema.Struct({ changed: Schema.Boolean, revision: RevisionSchema });
