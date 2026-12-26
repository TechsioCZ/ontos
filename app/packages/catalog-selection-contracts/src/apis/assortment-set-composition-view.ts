/**
 * Catalog's Set composition Read (`assortment-set-composition-v1`) as the Storefront API edge asks it for the storefront
 * workload (ADR-0041, E29 D2): the OBSERVE of one pinned Set Composition Revision, which states the Set's required
 * components. The answer is buyer-independent. Catalog's own request and response schemas conform to this view; the view
 * names only what a consumer decides on, so Catalog's completeness and provenance evidence stay with Assortment.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CatalogResourceRefSchema } from '../domain/catalog-resource-reference.ts';
import { CatalogSelectionSchema, SetCompositionSelectionRevisionSchema } from '../domain/catalog-selection.ts';
import { ProductRefSchema } from '../resources/product.ts';
import { VariantRefSchema } from '../resources/variant.ts';

const setCompositionRef = CatalogResourceRefSchema.check(
  Schema.makeFilter((ref) =>
    ref.resourceType === 'commerce.catalog.set-composition' ? undefined : 'Expected Set Composition Resource',
  ),
);

export const AssortmentSetCompositionViewRequestSchema = Schema.Struct({
  request: Schema.Struct({
    compositionRef: setCompositionRef,
    effectiveAt: Schema.DateTimeUtcFromString,
    operation: Schema.Literal('OBSERVE'),
    productRef: ProductRefSchema,
    requestedRevision: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0))),
    variantRef: VariantRefSchema,
  }),
});
export type AssortmentSetCompositionViewRequest = typeof AssortmentSetCompositionViewRequestSchema.Type;

const componentId = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(Schema.brand('SetComponentId'));

/** One required component of the pinned composition: a non-Set Selection with its stable identity. */
export const AssortmentSetCompositionViewComponentSchema = Schema.Struct({
  componentId,
  selection: CatalogSelectionSchema,
});

export const AssortmentSetCompositionViewResponseSchema = Schema.Struct({
  observation: Schema.Struct({
    composition: Schema.Struct({
      components: Schema.Array(AssortmentSetCompositionViewComponentSchema),
      productRef: ProductRefSchema,
      reference: SetCompositionSelectionRevisionSchema,
      variantRef: VariantRefSchema,
    }),
    requestedRevision: Schema.Finite,
  }),
  operation: Schema.Literal('OBSERVE'),
});
export type AssortmentSetCompositionViewResponse = typeof AssortmentSetCompositionViewResponseSchema.Type;

const problems = [
  makeProblemDetailsSchema('AssortmentSetCompositionViewInvalidProblem', 400),
  makeProblemDetailsSchema('AssortmentSetCompositionViewAuthenticationProblem', 401),
  makeProblemDetailsSchema('AssortmentSetCompositionViewForbiddenProblem', 403),
  makeProblemDetailsSchema('AssortmentSetCompositionViewNotFoundProblem', 404),
  makeProblemDetailsSchema('AssortmentSetCompositionViewPolicyConflictProblem', 409),
  makeProblemDetailsSchema('AssortmentSetCompositionViewPolicyProblem', 422),
  makeRetryableProblemDetailsSchema('AssortmentSetCompositionViewUnavailableProblem', 503),
  makeProblemDetailsSchema('AssortmentSetCompositionViewInternalProblem', 500),
] as const;

export const AssortmentSetCompositionViewApi = HttpApi.make('AssortmentSetCompositionViewApi').add(
  HttpApiGroup.make('assortmentSetComposition').add(
    HttpApiEndpoint.post('execute', '/reads/assortment-set-composition-v1', {
      error: problems,
      payload: AssortmentSetCompositionViewRequestSchema,
      success: AssortmentSetCompositionViewResponseSchema,
    }),
  ),
);
