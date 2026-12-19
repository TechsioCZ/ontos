import { DateTime, Schema } from 'effect';
import { sameCatalogSearchBasis } from './catalog-search-basis.ts';
import { CATALOG_SEARCH_PARSE_OPTIONS } from './catalog-search-member.ts';
import {
  CatalogSearchPricingRequestSchema,
  CatalogSearchPricingResponseSchema,
  CatalogSearchSelectionsResponseSchema,
  catalogSearchPricingMatchesRequest,
  catalogSearchSelectionsMatchRequest,
} from './catalog-search-pricing.ts';

export const CatalogRetailSearchPricingRequestSchema = CatalogSearchPricingRequestSchema;
export type CatalogRetailSearchPricingRequest = typeof CatalogRetailSearchPricingRequestSchema.Type;

const [verifiedSelections] = CatalogSearchSelectionsResponseSchema.members;
const sameRoster = Schema.toEquivalence(verifiedSelections.fields.products);
const verified = Schema.Struct({
  kind: Schema.Literal('verified'),
  pricing: CatalogSearchPricingResponseSchema.members[0],
  selections: verifiedSelections,
});
export const CatalogRetailSearchPricingResponseSchema = Schema.Union([
  verified.check(
    Schema.makeFilter(
      ({ pricing, selections }) =>
        (sameCatalogSearchBasis(selections.basis, pricing.basis) &&
          sameRoster(selections.products, pricing.products)) ||
        'Expected the same Catalog basis and ordered selection roster for Pricing',
    ),
  ),
  /**
   * The verified roster of these Products has more selections than one priced batch holds
   * (`CATALOG_SEARCH_PRICING_TARGET_LIMIT`): a fact about the question, not an outage, so retrying cannot help.
   */
  Schema.Struct({ kind: Schema.Literal('too_many') }),
  Schema.Struct({ kind: Schema.Literal('unavailable') }),
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogRetailSearchPricingResponse = typeof CatalogRetailSearchPricingResponseSchema.Type;

export const catalogRetailSearchPricingMatchesRequest = (
  request: CatalogRetailSearchPricingRequest,
  response: CatalogRetailSearchPricingResponse,
): boolean =>
  response.kind === 'verified' &&
  catalogSearchSelectionsMatchRequest(request, response.selections) &&
  catalogSearchPricingMatchesRequest(request, response.pricing, response.selections.products);

/** The owner uses microseconds, so the complete clock millisecond must fit before the cutoff. */
export const catalogRetailBasisCurrent = (now: DateTime.Utc, boundary: string | undefined) =>
  boundary === undefined ||
  now.pipe(DateTime.add({ milliseconds: 1 }), DateTime.formatIso).replace(/Z$/u, '000Z') <= boundary;

/** Both the Catalog publication and every quantity lease must still hold at the instant of release. */
export const catalogRetailSearchPricingCurrent = ({ pricing }: typeof verified.Type, now: DateTime.Utc): boolean => {
  const { nextBoundary } = pricing.basis;
  return (
    catalogRetailBasisCurrent(now, nextBoundary) &&
    pricing.handoffs.every(
      ({ evidence }) =>
        evidence.validUntil !== undefined &&
        DateTime.Order(DateTime.makeUnsafe(evidence.assessedAt), now) <= 0 &&
        DateTime.isLessThan(now, DateTime.makeUnsafe(evidence.validUntil)),
    )
  );
};
