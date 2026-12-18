import {
  catalogRetailBasisCurrent,
  catalogRetailSearchPricingCurrent,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { CatalogRetailSearchPricingResponse } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CATALOG_SEARCH_PRICING_TARGET_LIMIT,
  CatalogSearchPricingRequestSchema,
  catalogSearchPricingMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-search-pricing';
import type { CatalogSearchPricingRequest } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { catalogSearchSelectionsMatchRequest } from '@app/catalog-selection-contracts/catalog-search-selections';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { readCatalogSearchPricing, readCatalogSearchSelections } from './catalog-search-selections.ts';
import type { CatalogSearchSelectionsRequest } from './catalog-search-selections.ts';

const unavailable = { kind: 'unavailable' } as const;
interface Owners {
  readonly pricing: (
    request: CatalogSearchSelectionsRequest,
    amount: string,
  ) => ReturnType<typeof readCatalogSearchPricing>;
  readonly selections: (request: CatalogSearchSelectionsRequest) => ReturnType<typeof readCatalogSearchSelections>;
}

export const readCatalogRetailSearchPricingWith = Effect.fn('Catalog.readRetailSearchPricing')(function* readWith(
  request: CatalogSearchPricingRequest,
  owners: Owners,
): Effect.fn.Return<CatalogRetailSearchPricingResponse, never, SecureRandom.SecureRandom> {
  const parsed = Schema.decodeUnknownOption(CatalogSearchPricingRequestSchema)(request, CATALOG_SEARCH_PARSE_OPTIONS);
  if (Option.isNone(parsed)) {
    return unavailable;
  }
  const { amount, expectedBasis, productRefs } = parsed.value;
  const input = { expectedBasis, productRefs };
  const start = yield* DateTime.now;
  if (!catalogRetailBasisCurrent(start, expectedBasis.nextBoundary)) {
    return unavailable;
  }
  const selections = yield* owners.selections(input);
  if (selections.kind !== 'verified' || !catalogSearchSelectionsMatchRequest(input, selections)) {
    return unavailable;
  }
  // A verified roster past one batch is a fact about the question: no price is read, and no retry can price it.
  if (
    selections.products.reduce((count, product) => count + product.selections.length, 0) >
    CATALOG_SEARCH_PRICING_TARGET_LIMIT
  ) {
    return { kind: 'too_many' };
  }
  const dispatch = yield* DateTime.now;
  if (DateTime.isLessThan(dispatch, start) || !catalogRetailBasisCurrent(dispatch, expectedBasis.nextBoundary)) {
    return unavailable;
  }
  const pricing = yield* owners.pricing(input, amount);
  if (pricing.kind !== 'verified' || !catalogSearchPricingMatchesRequest(parsed.value, pricing, selections.products)) {
    return unavailable;
  }
  const release = yield* DateTime.now;
  const paired = { kind: 'verified', pricing, selections } as const;
  return DateTime.isLessThan(release, dispatch) || !catalogRetailSearchPricingCurrent(paired, release)
    ? unavailable
    : paired;
});

export const readCatalogRetailSearchPricing = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: CatalogSearchPricingRequest,
) =>
  readCatalogRetailSearchPricingWith(request, {
    pricing: (input, amount) => readCatalogSearchPricing(transaction, scope, input, amount),
    selections: (input) => readCatalogSearchSelections(transaction, scope, input, 'retail-roster'),
  });
