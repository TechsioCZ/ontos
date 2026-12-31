import {
  CatalogRetailSearchPricingRequestSchema,
  CatalogRetailSearchPricingResponseSchema,
  catalogRetailSearchPricingCurrent,
  catalogRetailSearchPricingMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { CatalogRetailSearchPricingRequest } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { CatalogResourceRef } from '@app/catalog-selection-contracts/catalog-resource-reference';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { STOREFRONT_SEARCH_PARSE_OPTIONS } from '@app/commerce-search-contracts/domain/storefront-search';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Option, Schema } from 'effect';
import { readNow } from '../query/read-clock.ts';

/** Catalog's verified roster of the asked Products: each selection with the Unit Catalog states for it. */
export type StockRosterProducts = readonly {
  readonly productRef: ProductRef;
  readonly selections: readonly {
    readonly quantityBasis: { readonly unitRef: CatalogResourceRef };
    readonly selection: { readonly packageOption?: unknown; readonly variantRef: VariantRef };
  }[];
}[];
export type CatalogStockRosterAnswer =
  | { readonly kind: 'named'; readonly products: StockRosterProducts }
  | { readonly kind: 'too_many' }
  | { readonly kind: 'unavailable' };
/** Reads Catalog's roster of a page's Products now; it never fails and keeps nothing. */
export type CatalogStockRosterRead = (
  productRefs: readonly ProductRef[],
  expectedBasis: CatalogSearchBasis,
) => Effect.Effect<CatalogStockRosterAnswer>;

const unavailable = { kind: 'unavailable' } as const;
const readRequest = Schema.decodeUnknownOption(
  Schema.toType(CatalogRetailSearchPricingRequestSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);
const readResponse = Schema.decodeUnknownOption(
  Schema.toType(CatalogRetailSearchPricingResponseSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);

/**
 * Asks Catalog's retail search roster for one unit of the page's Products only to learn their selections and Units;
 * its prices are never used. `too_many` is a fact about the question; every other refusal, failure or stale answer is
 * `unavailable`.
 */
export const catalogStockRoster = (
  call: (request: CatalogRetailSearchPricingRequest) => Effect.Effect<CallOutcome<unknown>>,
): CatalogStockRosterRead =>
  Effect.fnUntraced(function* stockRoster(productRefs: readonly ProductRef[], expectedBasis: CatalogSearchBasis) {
    const request = readRequest({ amount: '1', expectedBasis, productRefs });
    if (Option.isNone(request)) {
      return unavailable;
    }
    const answer = Option.flatMap(callAnswer(yield* call(request.value)), (value) => readResponse(value));
    if (Option.isNone(answer)) {
      return unavailable;
    }
    const roster = answer.value;
    if (roster.kind === 'too_many') {
      return { kind: 'too_many' } as const;
    }
    if (
      roster.kind !== 'verified' ||
      !catalogRetailSearchPricingMatchesRequest(request.value, roster) ||
      !catalogRetailSearchPricingCurrent(roster, yield* readNow)
    ) {
      return unavailable;
    }
    return { kind: 'named', products: roster.selections.products } as const;
  });
