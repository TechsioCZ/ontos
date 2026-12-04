import { Schema } from 'effect';

import { DiscoveryResponseSchema } from '../src/query/outcome.ts';
import { FullSearchRequestSchema, ListingRequestSchema, SuggestionsRequestSchema } from '../src/query/request.ts';

export { QUERY_PARSE_OPTIONS as STOREFRONT_SEARCH_PARSE_OPTIONS } from '../src/query/request.ts';

export const StorefrontSortKeySchema = Schema.Literals(['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC']);

export const StorefrontFullSearchRequestSchema = FullSearchRequestSchema;
export const StorefrontListingRequestSchema = ListingRequestSchema.mapFields((fields) => ({
  ...fields,
  sort: Schema.optionalKey(StorefrontSortKeySchema),
})).check(
  Schema.makeFilter(({ filters, query }) =>
    query === undefined
      ? (filters?.attributes?.length ?? 0) + (filters?.brands?.length ?? 0) + (filters?.categories?.length ?? 0) > 0
      : true,
  ),
);
export const StorefrontSuggestionsRequestSchema = SuggestionsRequestSchema.mapFields((fields) => ({
  ...fields,
  query: fields.query.check(Schema.isMinLength(1)),
}));

const [fullSearch, listing, suggestions] = DiscoveryResponseSchema.members;
const [empty, restart, listingResults] = listing.members;

export const StorefrontFullSearchResponseSchema = fullSearch;
export const StorefrontListingResponseSchema = Schema.Union([
  empty,
  restart,
  listingResults.mapFields((fields) => ({ ...fields, appliedSort: StorefrontSortKeySchema })),
]);
const [suggestionsEmpty, suggestionsDisabled, suggestionsResults] = suggestions.members;
export const StorefrontSuggestionsResponseSchema = Schema.Union([
  suggestionsEmpty,
  suggestionsDisabled,
  suggestionsResults.check(
    Schema.makeFilter(({ groups }) => new Set(groups.map(({ group }) => group)).size === groups.length),
  ),
]);

export type StorefrontFullSearchRequest = typeof StorefrontFullSearchRequestSchema.Type;
export type StorefrontFullSearchResponse = typeof StorefrontFullSearchResponseSchema.Type;
export type StorefrontListingRequest = typeof StorefrontListingRequestSchema.Type;
export type StorefrontListingResponse = typeof StorefrontListingResponseSchema.Type;
export type StorefrontSuggestionsRequest = typeof StorefrontSuggestionsRequestSchema.Type;
export type StorefrontSuggestionsResponse = typeof StorefrontSuggestionsResponseSchema.Type;
