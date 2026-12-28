/**
 * Catalog's Quantity Preparation as the Cart asks for it and as the Storefront API edge asks it for the same candidate
 * (ADR-0041): the CART_VALIDATION purpose and the whole Catalog Selection (a Variant, a Package Option, a Configuration, a
 * Set). The edge relays Catalog's own handoff; the Cart prepares and judges it again with Catalog. Catalog's own request and
 * response schemas conform to this view.
 */
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

const question = Schema.Struct({
  amount: Schema.String.check(Schema.isMaxLength(1000)),
  /** The Cart's own purpose, and the PRICING purpose of the handoff Pricing is decided on (Catalog's equivalence accepts no other). */
  purpose: Schema.Literals(['CART_VALIDATION', 'PRICING']),
  selection: CatalogSelectionSchema,
});
/** Catalog v2 returns one independent answer per question, in the same order. */
export const CartQuantityPreparationViewRequestSchema = Schema.Struct({
  items: Schema.Array(question).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});
const response = Schema.Struct({
  items: Schema.Array(CatalogQuantityHandoffSchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});
export type CartQuantityPreparationViewRequest = typeof CartQuantityPreparationViewRequestSchema.Type;

const problems = [
  makeProblemDetailsSchema('CartQuantityPreparationInvalidProblem', 400),
  makeProblemDetailsSchema('CartQuantityPreparationAuthenticationProblem', 401),
  makeProblemDetailsSchema('CartQuantityPreparationForbiddenProblem', 403),
  makeProblemDetailsSchema('CartQuantityPreparationNotFoundProblem', 404),
  makeProblemDetailsSchema('CartQuantityPreparationPolicyConflictProblem', 409),
  makeProblemDetailsSchema('CartQuantityPreparationPolicyProblem', 422),
  makeRetryableProblemDetailsSchema('CartQuantityPreparationUnavailableProblem', 503),
  makeProblemDetailsSchema('CartQuantityPreparationInternalProblem', 500),
] as const;

export const CartQuantityPreparationViewApi = HttpApi.make('CartQuantityPreparationViewApi').add(
  HttpApiGroup.make('quantityPreparation').add(
    HttpApiEndpoint.post('execute', '/reads/quantity-preparation', {
      error: problems,
      payload: CartQuantityPreparationViewRequestSchema,
      success: response,
    }),
  ),
);
