/**
 * The consumer view of `commerce.catalog.api.quantity-preparation` for one display price (ADR-0035): the edge states
 * the exact Variant and quantity, and hands Catalog's answer to Pricing without reading its facts into a public
 * answer. Pricing's own contract narrows it. The owner's request and response schemas conform to these.
 */
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

const uuid = Schema.String.check(Schema.isUUID());
const productRef = Schema.Struct({
  moduleId: Schema.Literal('commerce.catalog'),
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogProductResourceId'))),
  resourceType: Schema.Literal('commerce.catalog.product'),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogTenantId'))),
});
const variantRef = Schema.Struct({
  moduleId: Schema.Literal('commerce.catalog'),
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogVariantResourceId'))),
  resourceType: Schema.Literal('commerce.catalog.variant'),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogTenantId'))),
});

export const QuantityPreparationViewRequestSchema = Schema.Struct({
  amount: Schema.String.check(Schema.isMaxLength(1000)),
  purpose: Schema.Literal('PRICING'),
  selection: Schema.Struct({ productRef, variantRef }),
});
export type QuantityPreparationViewRequest = typeof QuantityPreparationViewRequestSchema.Type;

/** Catalog's own quantity handoff. A request contract decides what it prices; the edge only relays it. */
export const QuantityPreparationViewResponseSchema = CatalogQuantityHandoffSchema;

const problems = [
  makeProblemDetailsSchema('QuantityPreparationInvalidProblem', 400),
  makeProblemDetailsSchema('QuantityPreparationAuthenticationProblem', 401),
  makeProblemDetailsSchema('QuantityPreparationForbiddenProblem', 403),
  makeProblemDetailsSchema('QuantityPreparationNotFoundProblem', 404),
  makeProblemDetailsSchema('QuantityPreparationPolicyConflictProblem', 409),
  makeProblemDetailsSchema('QuantityPreparationPolicyProblem', 422),
  makeRetryableProblemDetailsSchema('QuantityPreparationUnavailableProblem', 503),
  makeProblemDetailsSchema('QuantityPreparationInternalProblem', 500),
] as const;

export const QuantityPreparationViewApi = HttpApi.make('QuantityPreparationViewApi').add(
  HttpApiGroup.make('quantityPreparation').add(
    HttpApiEndpoint.post('execute', '/reads/quantity-preparation', {
      error: problems,
      payload: QuantityPreparationViewRequestSchema,
      success: QuantityPreparationViewResponseSchema,
    }),
  ),
);
