import { ReadPermissionDenied } from '@app/core-runtime';
import { Effect, Match, Schema } from 'effect';
import type { Cause } from 'effect';

import { DiscoveryProductHitsSchema } from '../../shared/domain/discovery-result.ts';
import { FacetGroupsSchema } from '../../shared/domain/facets.ts';
import { CommerceSearchCategoryHitSchema, CommerceSearchContentHitSchema } from '../../shared/domain/identity.ts';
import { CommerceSearchUnavailable } from '../../shared/domain/unavailable.ts';
import { SearchSortSchema } from '../configuration/policy/schema.ts';
import { RestartRequired } from './errors.ts';
import { FullSearchRequestSchema, QUERY_PARSE_OPTIONS, QueryInvalid } from './request.ts';
import type { DiscoveryIntent, FullSearchIntent, ListingIntent, SuggestionIntent } from './request.ts';

export { RestartRequired } from './errors.ts';
export { QueryInvalid } from './request.ts';
const queryUnavailableTag = 'QueryUnavailable';
const unavailableFields = {
  code: CommerceSearchUnavailable.fields.code,
  retryable: Schema.Literal(true),
};
interface QueryUnavailableError extends Cause.YieldableError {
  readonly _tag: typeof queryUnavailableTag;
  readonly code: typeof unavailableFields.code.Type;
  readonly retryable: typeof unavailableFields.retryable.Type;
}
export const QueryUnavailable = Schema.TaggedError<QueryUnavailableError>()(queryUnavailableTag, unavailableFields);

const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const readyState = 'ready';
const disabledState = 'disabled';
const emptyState = 'empty_query';
const restartState = 'restart_required';
const resultsState = 'results';
const suggestionsState = 'suggestions';
const unavailableState = 'unavailable';
const DisabledSchema = Schema.Struct({ state: Schema.Literal(disabledState) });
/** Only an explicit effective setting may produce this internal state. Never derive it from readiness. */
const ExplicitDisabledSchema = Schema.Struct({
  setting: Schema.Literals(['TENANT', 'STOREFRONT']),
  state: Schema.Literal(disabledState),
});
const UnavailableSchema = Schema.Struct({ state: Schema.Literal(unavailableState) });
const EmptySchema = Schema.Struct({ state: Schema.Literal(emptyState) });
const RestartSchema = Schema.Struct({ state: Schema.Literal(restartState) });
const ProductPageSchema = Schema.Struct({
  hits: DiscoveryProductHitsSchema,
  next: FullSearchRequestSchema.fields.cursor,
  total: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literal('exact'),
      value: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
    }),
  ),
});
const readyGroup = <Hits extends Schema.Top>(hits: Hits) => Schema.Struct({ hits, state: Schema.Literal(readyState) });
const CategoryReadySchema = readyGroup(Schema.Array(CommerceSearchCategoryHitSchema));
const ContentReadySchema = readyGroup(Schema.Array(CommerceSearchContentHitSchema));
const categoryEvaluation = Schema.Union([CategoryReadySchema, ExplicitDisabledSchema, UnavailableSchema]);
const contentEvaluation = Schema.Union([ContentReadySchema, ExplicitDisabledSchema, UnavailableSchema]);
const FullSearchResultsSchema = Schema.Struct({
  categories: Schema.Union([CategoryReadySchema, DisabledSchema]),
  content: Schema.Union([ContentReadySchema, DisabledSchema]),
  products: Schema.Struct({ ...ProductPageSchema.fields, state: Schema.Literal(readyState) }),
  state: Schema.Literal(resultsState),
});
const ListingResultsSchema = Schema.Struct({
  appliedSort: SearchSortSchema,
  facets: Schema.optionalKey(FacetGroupsSchema),
  products: ProductPageSchema,
  state: Schema.Literal(resultsState),
});
const suggestionGroup = <const Group extends string, Hits extends Schema.Top>(group: Group, hits: Hits) =>
  Schema.Struct({ group: Schema.Literal(group), hits });
const ProductSuggestionsSchema = suggestionGroup('PRODUCTS', DiscoveryProductHitsSchema);
const CategorySuggestionsSchema = suggestionGroup('CATEGORIES', CategoryReadySchema.fields.hits);
const ContentSuggestionsSchema = suggestionGroup('CONTENT', ContentReadySchema.fields.hits);
const SuggestionsResultsSchema = Schema.Struct({
  groups: Schema.Array(Schema.Union([ProductSuggestionsSchema, CategorySuggestionsSchema, ContentSuggestionsSchema])),
  state: Schema.Literal(suggestionsState),
});
const responseSchemas = {
  full_search: Schema.Union([EmptySchema, RestartSchema, FullSearchResultsSchema]),
  listing: Schema.Union([EmptySchema, RestartSchema, ListingResultsSchema]),
  suggestions: Schema.Union([EmptySchema, DisabledSchema, SuggestionsResultsSchema]),
};
export const DiscoveryResponseSchema = Schema.Union([
  responseSchemas.full_search,
  responseSchemas.listing,
  responseSchemas.suggestions,
]);
export type DiscoveryResponse = typeof DiscoveryResponseSchema.Type;

const FullSearchOutcomeSchema = Schema.Struct({
  categories: categoryEvaluation,
  content: contentEvaluation,
  kind: Schema.Literal('full_search'),
  products: Schema.Union([ProductPageSchema, UnavailableSchema]),
});
const ListingOutcomeSchema = Schema.Struct({
  appliedSort: SearchSortSchema,
  facets: Schema.optionalKey(FacetGroupsSchema),
  kind: Schema.Literal('listing'),
  products: ProductPageSchema,
});
const ZeroLimitSuppressionSchema = Schema.Struct({ limit: Schema.Literal(0), state: Schema.Literal(disabledState) });
const suggestionEvaluation = <Group extends Schema.Top, Hits extends Schema.Top>(group: Group, hits: Hits) =>
  Schema.Struct({
    group,
    result: Schema.Union([readyGroup(hits), ExplicitDisabledSchema, ZeroLimitSuppressionSchema, UnavailableSchema]),
  });
const SuggestionEvaluationSchema = Schema.Union([
  suggestionEvaluation(ProductSuggestionsSchema.fields.group, ProductSuggestionsSchema.fields.hits),
  suggestionEvaluation(CategorySuggestionsSchema.fields.group, CategorySuggestionsSchema.fields.hits),
  suggestionEvaluation(ContentSuggestionsSchema.fields.group, ContentSuggestionsSchema.fields.hits),
]);
const SuggestionsOutcomeSchema = Schema.Struct({
  groups: Schema.Array(SuggestionEvaluationSchema).check(
    Schema.makeFilter((groups) => groups.length === 3 && new Set(groups.map(({ group }) => group)).size === 3),
  ),
  kind: Schema.Literal(suggestionsState),
});
export const DiscoveryOutcomeSchema = Schema.Union([
  FullSearchOutcomeSchema,
  ListingOutcomeSchema,
  SuggestionsOutcomeSchema,
  Schema.Struct({ kind: Schema.Literal(disabledState), setting: ExplicitDisabledSchema.fields.setting }),
  Schema.Struct({ kind: Schema.Literal(emptyState) }),
  Schema.Struct({ kind: Schema.Literal(restartState) }),
  Schema.Struct({ kind: Schema.Literals(['invalid', 'denied', unavailableState, 'discarded']) }),
  QueryInvalid,
  QueryUnavailable,
  RestartRequired,
]);
export type DiscoveryOutcome = typeof DiscoveryOutcomeSchema.Type;

type GroupEvaluation = typeof categoryEvaluation.Type | typeof contentEvaluation.Type;
const publicGroup = (group: GroupEvaluation) => (group.state === disabledState ? { state: disabledState } : group);

const mapDecodedOutcome = Effect.fnUntraced(function* mapDecodedOutcome(outcome: DiscoveryOutcome) {
  if (Schema.is(RestartRequired)(outcome)) {
    return { state: restartState } as const;
  }
  if (Schema.is(QueryInvalid)(outcome) || Schema.is(QueryUnavailable)(outcome)) {
    return yield* outcome;
  }
  return yield* Match.value(outcome).pipe(
    Match.discriminatorsExhaustive('kind')({
      denied: () =>
        Effect.fail(new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Discovery denied' })),
      disabled: () => Effect.succeed({ state: disabledState }),
      discarded: () => Effect.fail(unavailable()),
      empty_query: () => Effect.succeed({ state: emptyState }),
      full_search: ({ categories, content, products }) => {
        if (categories.state === unavailableState || content.state === unavailableState || 'state' in products) {
          return Effect.fail(unavailable());
        }
        return Effect.succeed({
          categories: publicGroup(categories),
          content: publicGroup(content),
          products: { ...products, state: readyState },
          state: resultsState,
        });
      },
      invalid: () => Effect.fail(new QueryInvalid({ code: 'commerce_search_invalid' })),
      listing: ({ appliedSort, facets, products }) => {
        const page = { appliedSort, products, state: resultsState };
        return Effect.succeed(facets === undefined ? page : { appliedSort, facets, products, state: resultsState });
      },
      restart_required: () => Effect.succeed({ state: restartState }),
      suggestions: ({ groups }) =>
        groups.some(({ result }) => result.state === unavailableState)
          ? Effect.fail(unavailable())
          : Effect.succeed({
              groups: groups.flatMap(({ group, result }) =>
                result.state === readyState ? [{ group, hits: result.hits }] : [],
              ),
              state: suggestionsState,
            }),
      unavailable: () => Effect.fail(unavailable()),
    }),
  );
});

type MappingError = QueryInvalid | QueryUnavailableError | ReadPermissionDenied;
const mapOutcome = Effect.fn('CommerceSearch.mapDiscoveryOutcome')(function* mapOutcome<Input>(
  intent: DiscoveryIntent,
  input: Input,
) {
  const outcome = yield* Schema.decodeUnknownEffect(
    DiscoveryOutcomeSchema,
    QUERY_PARSE_OPTIONS,
  )(input).pipe(Effect.catchTag('SchemaError', () => Effect.fail(unavailable())));
  if (
    intent.kind === 'listing' &&
    'kind' in outcome &&
    outcome.kind === 'listing' &&
    intent.facets !== 'include' &&
    outcome.facets !== undefined
  ) {
    return yield* unavailable();
  }
  const response = yield* mapDecodedOutcome(outcome);
  if (response.state === restartState && (intent.kind === 'suggestions' || intent.cursor === undefined)) {
    return yield* unavailable();
  }
  if (
    (response.state === emptyState && intent.purpose !== emptyState) ||
    ((response.state === resultsState || response.state === suggestionsState) && intent.purpose === emptyState)
  ) {
    return yield* unavailable();
  }
  // Validate against the requested operation, never the outcome's self-reported kind.
  return yield* Schema.decodeUnknownEffect(
    responseSchemas[intent.kind],
    QUERY_PARSE_OPTIONS,
  )(response).pipe(Effect.catchTag('SchemaError', () => Effect.fail(unavailable())));
});

/** This runs after the whole-relation release check, never on unverified Core pages. */
export function mapDiscoveryOutcome<Input>(
  intent: FullSearchIntent,
  outcome: Input,
): Effect.Effect<typeof responseSchemas.full_search.Type, MappingError>;
export function mapDiscoveryOutcome<Input>(
  intent: ListingIntent,
  outcome: Input,
): Effect.Effect<typeof responseSchemas.listing.Type, MappingError>;
export function mapDiscoveryOutcome<Input>(
  intent: SuggestionIntent,
  outcome: Input,
): Effect.Effect<typeof responseSchemas.suggestions.Type, MappingError>;
export function mapDiscoveryOutcome<Input>(
  intent: DiscoveryIntent,
  outcome: Input,
): Effect.Effect<DiscoveryResponse, MappingError>;
export function mapDiscoveryOutcome<Input>(intent: DiscoveryIntent, outcome: Input) {
  return mapOutcome(intent, outcome);
}
