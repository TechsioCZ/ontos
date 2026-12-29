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
  CatalogTaxCategoryQuestion,
  CatalogTaxCategoryRequest,
  CatalogTaxCategoryResponse,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { Array as Arr, Effect, Match, Schema } from 'effect';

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
export const catalogTaxCategoryKeyOf = (request: CatalogTaxCategoryQuestion): string =>
  [request.productId, request.variantId, request.packageDefinitionId ?? ''].join('|');

const isCategoryCode = Schema.is(TaxClassificationCodeSchema);

const answerOf = (
  request: CatalogTaxCategoryQuestion,
  response: CatalogTaxCategoryResponse['items'][number],
): CatalogTaxCategoryAnswer =>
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
    Match.when({ outcome: Match.is('NOT_STATED', 'AMBIGUOUS', 'INDETERMINATE') }, (): CatalogTaxCategoryAnswer =>
      CatalogTaxCategoryNotStatedSchema.make({}),
    ),
    Match.orElse((): CatalogTaxCategoryAnswer => CatalogTaxCategoryUnavailableSchema.make({})),
  );

type KeyedQuestion = readonly [string, CatalogTaxCategoryQuestion];
type KeyedAnswer = readonly [string, CatalogTaxCategoryAnswer];

/** Catalog v2 answers in request order. A length mismatch leaves the entire batch untrustworthy. */
const answersForBatch = (batch: readonly KeyedQuestion[]) => (outcome: CallOutcome<CatalogTaxCategoryResponse>) => {
  const items = Match.valueTags(outcome, {
    Forbidden: () => [],
    NotFound: () => batch.map(() => ({ outcome: 'NOT_STATED' as const })),
    Ok: ({ value }) => value.items,
    Rejected: () => [],
    Unavailable: () => [],
  });
  return batch.map(([key, question], index): KeyedAnswer => {
    const item = items.length === batch.length ? items[index] : undefined;
    return [key, item === undefined ? CatalogTaxCategoryUnavailableSchema.make({}) : answerOf(question, item)];
  });
};

export const catalogTaxCategoryFromCall = (call: CatalogTaxCategoryCall) =>
  Effect.fn('CatalogTaxCategoryOwner.ask')(function* ask(questions: readonly KeyedQuestion[]) {
    const batches = yield* Effect.forEach(
      Arr.chunksOf(questions, 30),
      (batch) => call({ items: batch.map(([, question]) => question) }).pipe(Effect.map(answersForBatch(batch))),
      { concurrency: 1 },
    );
    return batches.flat();
  });
