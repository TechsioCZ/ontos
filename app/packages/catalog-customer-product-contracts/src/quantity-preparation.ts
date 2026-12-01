/**
 * The consumer view of `commerce.catalog.api.quantity-preparation` for one display price (ADR-0035): the edge states
 * the exact Variant and quantity, and hands Catalog's answer to Pricing without reading its facts into a public
 * answer. Pricing's own contract decodes it. The owner's request and response schemas conform to these.
 */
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

/**
 * Catalog's quantity handoff with every field it states, as it stands. Only Pricing reads the facts: its request
 * contract decodes them, and refuses a handoff that is not `READY` and complete.
 */
export const QuantityPreparationViewResponseSchema = Schema.Struct({
  completeness: Schema.optionalKey(Schema.Json),
  divisible: Schema.optionalKey(Schema.Json),
  equivalentSelectionKey: Schema.optionalKey(Schema.Json),
  evidence: Schema.optionalKey(Schema.Json),
  hierarchyRevision: Schema.optionalKey(Schema.Json),
  ownerRevision: Schema.optionalKey(Schema.Json),
  packageContent: Schema.optionalKey(Schema.Json),
  packageRevision: Schema.optionalKey(Schema.Json),
  quantity: Schema.optionalKey(Schema.Json),
  quantityBasis: Schema.optionalKey(Schema.Json),
  reason: Schema.optionalKey(Schema.Json),
  selection: Schema.optionalKey(Schema.Json),
  status: Schema.Literals(['READY', 'INVALID', 'UNVERIFIABLE', 'STALE']),
  unitRef: Schema.optionalKey(Schema.Json),
});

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
