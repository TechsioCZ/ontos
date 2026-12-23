import { ReadPermissionDenied } from '@app/core-runtime';
import { Effect, Match, Option, Schema } from 'effect';
import type { Cause } from 'effect';

import {
  StorefrontCategorySuggestionsSchema,
  StorefrontContentSuggestionsSchema,
  StorefrontFullSearchResponseSchema,
  StorefrontListingFacetsSchema,
  StorefrontListingResponseSchema,
  StorefrontListingResultsSchema,
  StorefrontProductSuggestionsSchema,
  StorefrontSearchCategoriesReadySchema,
  StorefrontSearchContentReadySchema,
  StorefrontSearchGroupOrderSchema,
  StorefrontSearchProductPageSchema,
  StorefrontSortKeySchema,
  StorefrontSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { CommerceSearchUnavailable } from '../../shared/domain/unavailable.ts';
import { RestartRequired } from './errors.ts';
import { QUERY_PARSE_OPTIONS, QueryInvalid } from './request.ts';
import type { DiscoveryIntent } from './request.ts';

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
const readyState = 'ready' as const;
const disabledState = 'disabled' as const;
const emptyState = 'empty_query' as const;
const restartState = 'restart_required' as const;
const resultsState = 'results' as const;
const suggestionsState = 'suggestions' as const;
const unavailableState = 'unavailable' as const;
/** Only an explicit effective setting may produce this internal state. Never derive it from readiness. */
const ExplicitDisabledSchema = Schema.Struct({
  setting: Schema.Literals(['TENANT', 'STOREFRONT']),
  state: Schema.Literal(disabledState),
});
const UnavailableSchema = Schema.Struct({ state: Schema.Literal(unavailableState) });
const categoryEvaluation = Schema.Union([
  StorefrontSearchCategoriesReadySchema,
  ExplicitDisabledSchema,
  UnavailableSchema,
]);
const contentEvaluation = Schema.Union([StorefrontSearchContentReadySchema, ExplicitDisabledSchema, UnavailableSchema]);

/** The public answers are the published Search storefront responses, decoded per requested operation. */
const responseSchemas = {
  full_search: StorefrontFullSearchResponseSchema,
  listing: StorefrontListingResponseSchema,
  suggestions: StorefrontSuggestionsResponseSchema,
};
export const DiscoveryResponseSchema = Schema.Union([
  responseSchemas.full_search,
  responseSchemas.listing,
  responseSchemas.suggestions,
]);
export type DiscoveryResponse = typeof DiscoveryResponseSchema.Type;
type OperationResponse = { readonly [Kind in keyof typeof responseSchemas]: (typeof responseSchemas)[Kind]['Type'] };

const FullSearchOutcomeSchema = Schema.Struct({
  categories: categoryEvaluation,
  content: contentEvaluation,
  groupOrder: StorefrontSearchGroupOrderSchema,
  kind: Schema.Literal('full_search'),
  products: Schema.Union([StorefrontSearchProductPageSchema, UnavailableSchema]),
});
const ListingOutcomeSchema = Schema.Struct({
  appliedSort: StorefrontSortKeySchema,
  facets: Schema.optionalKey(StorefrontListingFacetsSchema),
  kind: Schema.Literal('listing'),
  metricScope: StorefrontListingResultsSchema.fields.metricScope,
  products: StorefrontSearchProductPageSchema,
  sorts: StorefrontListingResultsSchema.fields.sorts,
});
const ZeroLimitSuppressionSchema = Schema.Struct({ limit: Schema.Literal(0), state: Schema.Literal(disabledState) });
type SuggestionResult<Hits> =
  | { readonly hits: Hits; readonly state: typeof readyState }
  | typeof ExplicitDisabledSchema.Type
  | typeof ZeroLimitSuppressionSchema.Type
  | typeof UnavailableSchema.Type;
const readyGroup = <Hits extends Schema.Top>(hits: Hits) => Schema.Struct({ hits, state: Schema.Literal(readyState) });
const suggestionEvaluation = <Group extends Schema.Top, Hits extends Schema.Top>(group: Group, hits: Hits) =>
  Schema.Struct({
    group,
    result: Schema.Union([readyGroup(hits), ExplicitDisabledSchema, ZeroLimitSuppressionSchema, UnavailableSchema]),
  });
const SuggestionEvaluationSchema = Schema.Union([
  suggestionEvaluation(StorefrontProductSuggestionsSchema.fields.group, StorefrontProductSuggestionsSchema.fields.hits),
  suggestionEvaluation(
    StorefrontCategorySuggestionsSchema.fields.group,
    StorefrontCategorySuggestionsSchema.fields.hits,
  ),
  suggestionEvaluation(StorefrontContentSuggestionsSchema.fields.group, StorefrontContentSuggestionsSchema.fields.hits),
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

const publicGroup = <Ready extends { readonly state: typeof readyState }>(
  group: Ready | typeof ExplicitDisabledSchema.Type,
) => (group.state === disabledState ? { state: disabledState } : group);
/** A ready suggestion group keeps its hits paired with its own group; any other decision releases nothing. */
const readySuggestions = <Group, Hits>(evaluation: {
  readonly group: Group;
  readonly result: SuggestionResult<Hits>;
}) => (evaluation.result.state === readyState ? [{ group: evaluation.group, hits: evaluation.result.hits }] : []);
const releaseSuggestions = Match.type<typeof SuggestionEvaluationSchema.Type>().pipe(
  Match.discriminatorsExhaustive('group')({
    CATEGORIES: readySuggestions,
    CONTENT: readySuggestions,
    PRODUCTS: readySuggestions,
  }),
);
type ReleasedSuggestions = ReturnType<typeof releaseSuggestions>[number];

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
      full_search: ({ categories, content, groupOrder, products }) => {
        if (categories.state === unavailableState || content.state === unavailableState || 'state' in products) {
          return Effect.fail(unavailable());
        }
        return Effect.succeed({
          categories: publicGroup(categories),
          content: publicGroup(content),
          groupOrder,
          products: { ...products, state: readyState },
          state: resultsState,
        });
      },
      invalid: () => Effect.fail(new QueryInvalid({ code: 'commerce_search_invalid' })),
      listing: ({ appliedSort, facets, metricScope, products, sorts }) => {
        const page = { appliedSort, metricScope, products, sorts, state: resultsState };
        return Effect.succeed(facets === undefined ? page : { ...page, facets });
      },
      restart_required: () => Effect.succeed({ state: restartState }),
      suggestions: ({ groups }) =>
        groups.some(({ result }) => result.state === unavailableState)
          ? Effect.fail(unavailable())
          : Effect.succeed({
              groups: groups.flatMap<ReleasedSuggestions>(releaseSuggestions),
              state: suggestionsState,
            }),
      unavailable: () => Effect.fail(unavailable()),
    }),
  );
});

type MappedOutcome = Effect.Success<ReturnType<typeof mapDecodedOutcome>>;
/** What one operation answers for a mapped outcome; none when its published response does not admit it. */
type Admission = {
  readonly [Kind in DiscoveryIntent['kind']]: (response: MappedOutcome) => Option.Option<OperationResponse[Kind]>;
};
const refused = () => Option.none();
/**
 * The answers each operation's published response admits, by state and, for results, by the members only that
 * operation's results carry: an answer of one operation's results is never another operation's. The compiler checks
 * every admitted answer against the published response type, so the return type below follows from this table.
 */
const admitted: Admission = {
  full_search: Match.type<MappedOutcome>().pipe(
    Match.discriminatorsExhaustive('state')({
      disabled: refused,
      empty_query: Option.some,
      restart_required: Option.some,
      results: (results) => ('categories' in results ? Option.some(results) : Option.none()),
      suggestions: refused,
    }),
  ),
  listing: Match.type<MappedOutcome>().pipe(
    Match.discriminatorsExhaustive('state')({
      disabled: refused,
      empty_query: Option.some,
      restart_required: Option.some,
      results: (results) => ('appliedSort' in results ? Option.some(results) : Option.none()),
      suggestions: refused,
    }),
  ),
  suggestions: Match.type<MappedOutcome>().pipe(
    Match.discriminatorsExhaustive('state')({
      disabled: Option.some,
      empty_query: Option.some,
      restart_required: refused,
      results: refused,
      suggestions: Option.some,
    }),
  ),
};

type MappingError = QueryInvalid | QueryUnavailableError | ReadPermissionDenied;
const mapOutcome = Effect.fn('CommerceSearch.mapDiscoveryOutcome')(function* mapOutcome<
  Intent extends DiscoveryIntent,
  Input,
>(intent: Intent, input: Input) {
  // Bound before any narrowing of `intent`, so the admitted answer keeps the requested operation's response type.
  const { kind }: { readonly kind: Intent['kind'] } = intent;
  const admit = admitted[kind];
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
  /*
   * Admit by the requested operation, never the outcome's self-reported kind. `DiscoveryOutcomeSchema` above already
   * decoded every member of a results answer against the published member schemas, and the mapping builds the answer
   * from known members only; decoding the page again per request re-ran every hit's filters a second time. The unit
   * tests decode each mapped answer strictly against the published response, so a leaked member fails there.
   */
  const answer = admit(response);
  if (Option.isNone(answer)) {
    return yield* unavailable();
  }
  return answer.value;
});

/** This runs after the whole-relation release check, never on unverified Core pages. */
export const mapDiscoveryOutcome = <Intent extends DiscoveryIntent, Input>(
  intent: Intent,
  outcome: Input,
): Effect.Effect<OperationResponse[Intent['kind']], MappingError> => mapOutcome(intent, outcome);
