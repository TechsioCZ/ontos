/**
 * TAX's own question to Catalog about the tax category of one sale (#892, #1958): which category do you state for this
 * Variant, or for this Package Option of it? TAX takes the classification of the prospective Tax from the answer and from
 * nothing a caller states, exactly as the public gross price does from the category of a request.
 *
 * The question is a declared operation of the calling Read (`commerce.tax.requirement.purchase-purpose-tax*-catalog-category`):
 * the Shell relays the request's own subject (the Storefront workload that asks) to Catalog's Read, which admits TAX only
 * for that workload. TAX never builds a credential of its own. A call that is not answered, an answer about another
 * selection and a category outside TAX's vocabulary are each "not answered", never a category.
 */
import type { CallOutcome } from '@app/core-runtime/sdk';
import type {
  CatalogTaxCategoryRequest,
  CatalogTaxCategoryResponse,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { Effect, Match, Schema } from 'effect';

import {
  CatalogTaxCategoryNotStatedSchema,
  CatalogTaxCategoryStatedSchema,
  CatalogTaxCategoryUnavailableSchema,
} from './purchase-owner-facts.ts';
import type { CatalogTaxCategoryAnswer } from './purchase-owner-facts.ts';

import { TaxClassificationCodeSchema } from '../domain/tax-classification.ts';

export type CatalogTaxCategoryCall = (
  request: CatalogTaxCategoryRequest,
) => Effect.Effect<CallOutcome<CatalogTaxCategoryResponse>>;

/** The key under which TAX keeps the answer for one asked selection. */
export const catalogTaxCategoryKeyOf = (request: CatalogTaxCategoryRequest): string =>
  [request.productId, request.variantId, request.packageDefinitionId ?? ''].join('|');

const isCategoryCode = Schema.is(TaxClassificationCodeSchema);

const answerOf = (request: CatalogTaxCategoryRequest, response: CatalogTaxCategoryResponse): CatalogTaxCategoryAnswer =>
  Match.value(response).pipe(
    Match.when({ outcome: 'STATED' }, (stated): CatalogTaxCategoryAnswer =>
      stated.productId === request.productId &&
      stated.variantId === request.variantId &&
      stated.packageDefinitionId === request.packageDefinitionId &&
      isCategoryCode(stated.category)
        ? CatalogTaxCategoryStatedSchema.make({
            category: stated.category,
            factRef: stated.factRef,
            factRevisionRef: stated.factRevisionRef,
          })
        : CatalogTaxCategoryUnavailableSchema.make({}),
    ),
    Match.orElse((): CatalogTaxCategoryAnswer => CatalogTaxCategoryNotStatedSchema.make({})),
  );

/** One call to Catalog's Read; any outcome that is not its own answer is an outage, and an unknown selection states none. */
export const catalogTaxCategoryFromCall = (call: CatalogTaxCategoryCall) =>
  Effect.fn('CatalogTaxCategoryOwner.ask')(function* ask(request: CatalogTaxCategoryRequest) {
    const outcome = yield* call(request);
    return Match.valueTags(outcome, {
      Forbidden: (): CatalogTaxCategoryAnswer => CatalogTaxCategoryUnavailableSchema.make({}),
      NotFound: (): CatalogTaxCategoryAnswer => CatalogTaxCategoryNotStatedSchema.make({}),
      Ok: ({ value }): CatalogTaxCategoryAnswer => answerOf(request, value),
      Rejected: (): CatalogTaxCategoryAnswer => CatalogTaxCategoryUnavailableSchema.make({}),
      Unavailable: (): CatalogTaxCategoryAnswer => CatalogTaxCategoryUnavailableSchema.make({}),
    });
  });
