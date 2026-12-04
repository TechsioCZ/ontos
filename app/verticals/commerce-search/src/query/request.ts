import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { GuestStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { Effect, Schema } from 'effect';

import {
  FacetAttributeDefinitionRefSchema,
  FacetBrandRefSchema,
  FacetDecimalSchema,
  FacetUnitRefSchema,
  FacetValueSchema,
  compareFacetDecimals,
  facetValueKey,
} from '../../shared/domain/facets.ts';
import { CommerceSearchInvalid } from '../../shared/domain/invalid.ts';
import { canonicalCatalogRefCheck } from '../../shared/domain/target-hint.ts';
import { SearchSortSchema } from '../configuration/policy/schema.ts';

export const QUERY_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;
export class QueryInvalid extends Schema.TaggedError<QueryInvalid>()('QueryInvalid', {
  code: CommerceSearchInvalid.fields.code,
}) {}

const invalid = () => new QueryInvalid({ code: 'commerce_search_invalid' });
const representable = Schema.makeFilter((value: string) => value.isWellFormed() && !value.includes('\u0000'));
const QueryTextSchema = Schema.String.check(Schema.isMaxLength(200), representable);
const CursorSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024), representable);
const RangeSchema = Schema.Struct({
  max: Schema.optionalKey(FacetDecimalSchema),
  min: Schema.optionalKey(FacetDecimalSchema),
  unitRef: FacetUnitRefSchema,
}).check(
  Schema.makeFilter(({ max, min }) =>
    max === undefined ? min !== undefined : min === undefined || compareFacetDecimals(min, max) <= 0,
  ),
);
const AttributeValueSchema = FacetValueSchema.check(
  Schema.makeFilter((value) => value.kind !== 'category' && value.kind !== 'brand'),
  Schema.makeFilter((value) =>
    value.kind === 'text' ? value.text.isWellFormed() && !value.text.includes('\u0000') : true,
  ),
);
const AttributeFilterSchema = Schema.Struct({
  definitionRef: FacetAttributeDefinitionRefSchema,
  range: Schema.optionalKey(RangeSchema),
  values: Schema.optionalKey(
    Schema.Array(AttributeValueSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50),
      Schema.makeFilter((values) => new Set(values.map(facetValueKey)).size === values.length),
    ),
  ),
}).check(Schema.makeFilter(({ range, values }) => (range === undefined) !== (values === undefined)));

export const ListingFiltersSchema = Schema.Struct({
  attributes: Schema.optionalKey(Schema.Array(AttributeFilterSchema).check(Schema.isMaxLength(20))),
  brands: Schema.optionalKey(Schema.Array(FacetBrandRefSchema).check(Schema.isMaxLength(20))),
  categories: Schema.optionalKey(
    Schema.Array(ProductCategoryRefSchema.check(canonicalCatalogRefCheck)).check(Schema.isMaxLength(20)),
  ),
});
export type ListingFilters = typeof ListingFiltersSchema.Type;

const pageFields = {
  cursor: Schema.optionalKey(CursorSchema),
  languageTag: GuestStorefrontDiscoveryContextRequestSchema.fields.languageTag.check(representable),
  pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 1 }))),
};
export const FullSearchRequestSchema = Schema.Struct({ ...pageFields, query: QueryTextSchema });
export const ListingRequestSchema = Schema.Struct({
  ...pageFields,
  facets: Schema.optionalKey(Schema.Literals(['include', 'omit'])),
  filters: Schema.optionalKey(ListingFiltersSchema),
  query: Schema.optionalKey(QueryTextSchema),
  sort: Schema.optionalKey(SearchSortSchema),
});
export const SuggestionsRequestSchema = Schema.Struct({
  languageTag: pageFields.languageTag,
  query: QueryTextSchema,
});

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
  ...FullSearchRequestSchema.fields,
  kind: Schema.Literal(fullSearchKind),
  purpose: Schema.Literals([textPurpose, emptyPurpose]),
}).check(textPurposeMatches);
export type FullSearchIntent = typeof FullSearchIntentSchema.Type;
export const ListingIntentSchema = Schema.Struct({
  ...ListingRequestSchema.fields,
  kind: Schema.Literal(listingKind),
  purpose: Schema.Literals([textPurpose, browsePurpose, emptyPurpose]),
}).check(Schema.makeFilter(({ filters, purpose, query }) => purpose === derivePurpose(query, filters)));
export type ListingIntent = typeof ListingIntentSchema.Type;
export const SuggestionIntentSchema = Schema.Struct({
  ...SuggestionsRequestSchema.fields,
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
    FullSearchRequestSchema,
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
    ListingRequestSchema,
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
    SuggestionsRequestSchema,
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
