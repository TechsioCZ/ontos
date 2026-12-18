import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { ProductVariantIdSchema } from '@app/catalog/domain/product';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { SymmyKeptVariantSalesTermsSchema } from '../domain/symmy-product-batch.ts';

/** The Catalog Variants whose ERP sales terms the Shell's copy into the shop reads: one page of at most 100. */
export const SymmyVariantSalesTermsRequestSchema = Schema.Struct({
  variantIds: Schema.Array(ProductVariantIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type SymmyVariantSalesTermsRequest = typeof SymmyVariantSalesTermsRequestSchema.Type;

/** The terms kept for each asked Variant that has any; a Variant the ERP stated none for is absent. */
export const SymmyVariantSalesTermsResponseSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ salesTerms: SymmyKeptVariantSalesTermsSchema, variantId: ProductVariantIdSchema }),
  ),
});
export type SymmyVariantSalesTermsResponse = typeof SymmyVariantSalesTermsResponseSchema.Type;

export const SymmyVariantSalesTermsAuthenticationProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsAuthenticationProblem',
  401,
);
export const SymmyVariantSalesTermsInvalidProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsInvalidProblem',
  400,
);
export const SymmyVariantSalesTermsUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'SymmyVariantSalesTermsUnavailableProblem',
  503,
);
export const SymmyVariantSalesTermsForbiddenProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsForbiddenProblem',
  403,
);
export const SymmyVariantSalesTermsNotFoundProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsNotFoundProblem',
  404,
);
export const SymmyVariantSalesTermsPolicyProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsPolicyProblem',
  422,
);
export const SymmyVariantSalesTermsPolicyConflictProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsPolicyConflictProblem',
  409,
);
export const SymmyVariantSalesTermsInternalProblemSchema = makeProblemDetailsSchema(
  'SymmyVariantSalesTermsInternalProblem',
  500,
);

export const SymmyVariantSalesTermsApi = HttpApi.make('SymmyVariantSalesTermsApi').add(
  HttpApiGroup.make('symmyVariantSalesTerms').add(
    HttpApiEndpoint.post('execute', '/reads/symmy-variant-sales-terms', {
      error: [
        SymmyVariantSalesTermsInvalidProblemSchema,
        SymmyVariantSalesTermsAuthenticationProblemSchema,
        SymmyVariantSalesTermsForbiddenProblemSchema,
        SymmyVariantSalesTermsNotFoundProblemSchema,
        SymmyVariantSalesTermsPolicyConflictProblemSchema,
        SymmyVariantSalesTermsPolicyProblemSchema,
        SymmyVariantSalesTermsUnavailableProblemSchema,
        SymmyVariantSalesTermsInternalProblemSchema,
      ],
      payload: SymmyVariantSalesTermsRequestSchema,
      success: SymmyVariantSalesTermsResponseSchema,
    }),
  ),
);
