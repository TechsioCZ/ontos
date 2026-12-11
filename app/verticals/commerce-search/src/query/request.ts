import { Effect, Schema } from 'effect';

import {
  StorefrontFullSearchRequestSchema,
  StorefrontListingRequestSchema,
  StorefrontSuggestionsRequestSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontListingFilters } from '@app/commerce-search-contracts/domain/storefront-search';
import { CommerceSearchInvalid } from '../../shared/domain/invalid.ts';

export const QUERY_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;
export class QueryInvalid extends Schema.TaggedError<QueryInvalid>()('QueryInvalid', {
  code: CommerceSearchInvalid.fields.code,
}) {}

const invalid = () => new QueryInvalid({ code: 'commerce_search_invalid' });

/*
 * The wire requests are the published Search storefront contract itself (`StorefrontFullSearchRequestSchema` and its
 * siblings); Search decodes exactly what a storefront may send, never a second copy of it.
 */
type ListingFilters = StorefrontListingFilters;

const fullSearchKind = 'full_search';
const listingKind = 'listing';
const suggestionsKind = 'suggestions';
const emptyPurpose = 'empty_query';
const textPurpose = 'text';
const browsePurpose = 'browse';
function derivePurpose(query: string): typeof textPurpose | typeof emptyPurpose;
function derivePurpose(
  query: string | undefined,
  filters: ListingFilters | undefined,
): typeof textPurpose | typeof emptyPurpose | typeof browsePurpose;
function derivePurpose(query: string | undefined, filters?: ListingFilters) {
  if (query !== undefined && query.trim().length > 0) {
    return textPurpose;
  }
  return (filters?.attributes?.length ?? 0) > 0 ||
    (filters?.brands?.length ?? 0) > 0 ||
    (filters?.categories?.length ?? 0) > 0
    ? browsePurpose
    : emptyPurpose;
}
const textPurposeMatches = Schema.makeFilter(
  ({ purpose, query }: { purpose: string; query: string }) => purpose === derivePurpose(query),
);
export const FullSearchIntentSchema = Schema.Struct({
  ...StorefrontFullSearchRequestSchema.fields,
  kind: Schema.Literal(fullSearchKind),
  purpose: Schema.Literals([textPurpose, emptyPurpose]),
}).check(textPurposeMatches);
export type FullSearchIntent = typeof FullSearchIntentSchema.Type;
export const ListingIntentSchema = Schema.Struct({
  ...StorefrontListingRequestSchema.fields,
  kind: Schema.Literal(listingKind),
  purpose: Schema.Literals([textPurpose, browsePurpose, emptyPurpose]),
}).check(Schema.makeFilter(({ filters, purpose, query }) => purpose === derivePurpose(query, filters)));
export type ListingIntent = typeof ListingIntentSchema.Type;
export const SuggestionIntentSchema = Schema.Struct({
  ...StorefrontSuggestionsRequestSchema.fields,
  kind: Schema.Literal(suggestionsKind),
  purpose: Schema.Literals([textPurpose, emptyPurpose]),
}).check(textPurposeMatches);
export type SuggestionIntent = typeof SuggestionIntentSchema.Type;
export const DiscoveryIntentSchema = Schema.Union([
  FullSearchIntentSchema,
  ListingIntentSchema,
  SuggestionIntentSchema,
]);
export type DiscoveryIntent = typeof DiscoveryIntentSchema.Type;

/** Query bytes stay request-local and unmodified, including exact code spelling. */
export const decodeFullSearch = Effect.fn('CommerceSearch.decodeFullSearch')(<Input>(input: Input) =>
  Schema.decodeUnknownEffect(
    StorefrontFullSearchRequestSchema,
    QUERY_PARSE_OPTIONS,
  )(input).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(invalid())),
    Effect.map((request): FullSearchIntent => ({
      ...request,
      kind: fullSearchKind,
      purpose: derivePurpose(request.query),
    })),
  ),
);

/** Effective allowed-sort and required-metric readiness checks follow decoding in the query builder. */
export const decodeListing = Effect.fn('CommerceSearch.decodeListing')(<Input>(input: Input) =>
  Schema.decodeUnknownEffect(
    StorefrontListingRequestSchema,
    QUERY_PARSE_OPTIONS,
  )(input).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(invalid())),
    Effect.map((request): ListingIntent => ({
      ...request,
      kind: listingKind,
      purpose: derivePurpose(request.query, request.filters),
    })),
  ),
);

export const decodeSuggestions = Effect.fn('CommerceSearch.decodeSuggestions')(<Input>(input: Input) =>
  Schema.decodeUnknownEffect(
    StorefrontSuggestionsRequestSchema,
    QUERY_PARSE_OPTIONS,
  )(input).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(invalid())),
    Effect.map((request): SuggestionIntent => ({
      ...request,
      kind: suggestionsKind,
      purpose: derivePurpose(request.query),
    })),
  ),
);
