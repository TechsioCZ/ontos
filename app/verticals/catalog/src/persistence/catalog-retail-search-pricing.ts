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
import { trustedNow } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { readCatalogSearchPricing, readCatalogSearchSelections } from './catalog-search-selections.ts';
import type { CatalogSearchSelectionsRequest, SearchSelectionDiagnostic } from './catalog-search-selections.ts';

const unavailable = { kind: 'unavailable' } as const;
type Failure = NonNullable<SearchSelectionDiagnostic['reason']>;
const withheld = (
  stage: 'selections' | 'pricing' | 'release' | 'start' | 'dispatch',
  reason: Failure | 'incomplete' | 'unavailable' | 'mismatch' | 'stale',
) => Effect.logWarning('Catalog retail search pricing withheld', { reason, stage }).pipe(Effect.as(unavailable));

interface Owners {
  readonly pricing: (
    request: CatalogSearchSelectionsRequest,
    amount: string,
    diagnostic: SearchSelectionDiagnostic,
  ) => ReturnType<typeof readCatalogSearchPricing>;
  readonly selections: (
    request: CatalogSearchSelectionsRequest,
    diagnostic: SearchSelectionDiagnostic,
  ) => ReturnType<typeof readCatalogSearchSelections>;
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
  const start = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(start)) {
    return yield* withheld('start', 'unavailable');
  }
  if (!catalogRetailBasisCurrent(start.value, expectedBasis.nextBoundary)) {
    return yield* withheld('start', 'stale');
  }
  const diagnostic: SearchSelectionDiagnostic = {};
  const selections = yield* owners.selections(input, diagnostic);
  if (selections.kind !== 'verified' || !catalogSearchSelectionsMatchRequest(input, selections)) {
    return yield* withheld(
      'selections',
      selections.kind === 'verified' ? 'mismatch' : (diagnostic.reason ?? selections.kind),
    );
  }
  // A verified roster past one batch is a fact about the question: no price is read, and no retry can price it.
  if (
    selections.products.reduce((count, product) => count + product.selections.length, 0) >
    CATALOG_SEARCH_PRICING_TARGET_LIMIT
  ) {
    return { kind: 'too_many' };
  }
  const dispatch = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(dispatch)) {
    return yield* withheld('dispatch', 'unavailable');
  }
  if (
    DateTime.isLessThan(dispatch.value, start.value) ||
    !catalogRetailBasisCurrent(dispatch.value, expectedBasis.nextBoundary)
  ) {
    return yield* withheld('dispatch', 'stale');
  }
  const pricing = yield* owners.pricing(input, amount, diagnostic);
  if (pricing.kind !== 'verified' || !catalogSearchPricingMatchesRequest(parsed.value, pricing, selections.products)) {
    return yield* withheld('pricing', pricing.kind === 'verified' ? 'mismatch' : (diagnostic.reason ?? pricing.kind));
  }
  const release = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(release)) {
    return yield* withheld('release', 'unavailable');
  }
  const paired = { kind: 'verified', pricing, selections } as const;
  return DateTime.isLessThan(release.value, dispatch.value) || !catalogRetailSearchPricingCurrent(paired, release.value)
    ? yield* withheld('release', 'stale')
    : paired;
});

export const readCatalogRetailSearchPricing = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: CatalogSearchPricingRequest,
) =>
  readCatalogRetailSearchPricingWith(request, {
    pricing: (input, amount, diagnostic) => readCatalogSearchPricing(transaction, scope, input, amount, diagnostic),
    selections: (input, diagnostic) => readCatalogSearchSelections(transaction, scope, input, diagnostic),
  });
