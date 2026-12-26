/**
 * The consumer view of `commerce.catalog.api.quantity-preparation` for one display price (ADR-0036): the edge states
 * the exact Variant and quantity, and hands Catalog's answer to Pricing without reading its facts into a public
 * answer. Pricing's own contract narrows it. The owner's request and response schemas conform to these.
 */
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

const CATALOG_MODULE = 'commerce.catalog';
const uuid = Schema.String.check(Schema.isUUID());
const productRef = Schema.Struct({
  moduleId: Schema.Literal(CATALOG_MODULE),
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogProductResourceId'))),
  resourceType: Schema.Literal('commerce.catalog.product'),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogTenantId'))),
});
const variantRef = Schema.Struct({
  moduleId: Schema.Literal(CATALOG_MODULE),
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogVariantResourceId'))),
  resourceType: Schema.Literal('commerce.catalog.variant'),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogTenantId'))),
});

const packageDefinitionRef = Schema.Struct({
  moduleId: Schema.Literal(CATALOG_MODULE),
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogPackageDefinitionResourceId'))),
  resourceType: Schema.Literal('commerce.catalog.package-definition'),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('CatalogTenantId'))),
});

export const QuantityPreparationViewQuestionSchema = Schema.Struct({
  amount: Schema.String.check(Schema.isMaxLength(1000)),
  purpose: Schema.Literal('PRICING'),
  selection: Schema.Struct({
    /** A whole pack of the Variant, at its content revision; absent for the Variant sold on its own. */
    packageOption: Schema.optionalKey(
      Schema.Struct({
        contentRevision: Schema.Struct({
          resourceRef: packageDefinitionRef,
          revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
        }),
        optionRef: packageDefinitionRef,
      }),
    ),
    productRef,
    variantRef,
  }),
});
export type QuantityPreparationViewQuestion = typeof QuantityPreparationViewQuestionSchema.Type;

/** Catalog's own quantity handoff. A request contract decides what it prices; the edge only relays it. */
export const QuantityPreparationViewAnswerSchema = CatalogQuantityHandoffSchema;

/** Each question has one independent answer in request order, including repeated questions and refusals. */
export const QuantityPreparationViewRequestSchema = Schema.Struct({
  items: Schema.Array(QuantityPreparationViewQuestionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});
export type QuantityPreparationViewRequest = typeof QuantityPreparationViewRequestSchema.Type;
export const QuantityPreparationViewResponseSchema = Schema.Struct({
  items: Schema.Array(QuantityPreparationViewAnswerSchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});
export type QuantityPreparationViewResponse = typeof QuantityPreparationViewResponseSchema.Type;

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
