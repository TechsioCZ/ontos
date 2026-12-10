import { UntrustedSearchPlanSchema } from '@app/core-runtime/search/planning/contract';
import type { PlanningContext, PlanningRequest, UntrustedSearchPlan } from '@app/core-runtime/search/planning/contract';
import {
  SearchPlanningBudgetExceeded,
  SearchPlanningClarification,
  SearchPlanningInvalid,
  planningSchemaFailure,
} from '@app/core-runtime/search/planning/errors';
import { Effect, Schema } from 'effect';

import type { GroupLimitsSchema, SearchSort } from '../../configuration/policy/schema.ts';
import type { DiscoveryIntent } from '../request.ts';
import { DiscoveryIntentSchema, QUERY_PARSE_OPTIONS } from '../request.ts';
import { StorefrontListingRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { deriveHardPredicates } from './intent.ts';
import type { CommercePredicateAuthority } from './intent.ts';

export const commerceDiscoveryOperation = 'commerce-search.discovery';
const completeMode = 'complete';
const relevance = 'RELEVANCE';
const ascending = new Set<SearchSort>(['TITLE_ASC', 'PRICE_ASC']);

export const CommerceDiscoveryArgumentsSchema = Schema.Struct({
  cursor: StorefrontListingRequestSchema.fields.cursor,
  facets: StorefrontListingRequestSchema.fields.facets,
  kind: Schema.Literals(DiscoveryIntentSchema.members.map(({ fields }) => fields.kind.literal)),
  languageTag: StorefrontListingRequestSchema.fields.languageTag,
  query: StorefrontListingRequestSchema.fields.query,
});
type MutableDiscoveryArguments = {
  -readonly [
    K in keyof typeof CommerceDiscoveryArgumentsSchema.Type
  ]: (typeof CommerceDiscoveryArgumentsSchema.Type)[K];
};

type CommercePlanningContext = PlanningContext & { readonly consumer: 'commerce-search' };

export const commercePlanningContext = (
  scope: PlanningContext['scope'],
  consumerScope: string,
): CommercePlanningContext => ({
  consumer: 'commerce-search',
  consumerScope,
  purpose: 'storefront-discovery',
  scope,
});

interface CommercePlanInput {
  readonly authority: CommercePredicateAuthority;
  readonly context: CommercePlanningContext;
  readonly defaultSort?: SearchSort;
  readonly intent: DiscoveryIntent;
  readonly limits: PlanningRequest['limits'];
  readonly mode?: typeof completeMode;
  readonly preferences?: PlanningRequest['preferences'];
  /** Effective caps; disabled groups contribute zero. */
  readonly suggestionCaps: typeof GroupLimitsSchema.Type;
}

interface CompleteDiscoveryPlan {
  readonly intent: DiscoveryIntent;
  readonly kind: typeof completeMode;
  readonly request: PlanningRequest;
}
interface CandidateDiscoveryPlan {
  readonly kind: 'planned';
  readonly proposal: UntrustedSearchPlan;
  readonly request: PlanningRequest;
}
const emptyQuery = 'empty_query';
interface SkippedDiscoveryPlan {
  readonly kind: typeof emptyQuery | 'no_suggestions';
}
export type CommerceDiscoveryPlan = CandidateDiscoveryPlan | CompleteDiscoveryPlan | SkippedDiscoveryPlan;

type DiscoveryStepInput = Pick<CommercePlanInput, 'intent' | 'suggestionCaps'>;
const discoveryRead = ({ intent, suggestionCaps }: DiscoveryStepInput) => {
  const args: MutableDiscoveryArguments = { kind: intent.kind, languageTag: intent.languageTag };
  if (intent.kind !== 'suggestions' && intent.cursor !== undefined) {
    args.cursor = intent.cursor;
  }
  if (intent.kind === 'listing' && intent.facets !== undefined) {
    args.facets = intent.facets;
  }
  if (intent.purpose === 'text' && intent.query !== undefined) {
    args.query = intent.query;
  }
  return {
    arguments: args,
    limit:
      intent.kind === 'suggestions'
        ? suggestionCaps.categories + suggestionCaps.content + suggestionCaps.products
        : (intent.pageSize ?? 24),
  };
};

/** Install as the registered read's local validator, closing over the admitted request, never a proposal. */
export const makeCommerceDiscoveryValidator = (input: DiscoveryStepInput) => {
  const expected = discoveryRead(input);
  const empty = input.intent.purpose === emptyQuery;
  return Effect.fn('CommerceSearch.validateDiscoveryRead')(function* validate(step: {
    readonly arguments: unknown;
    readonly limit: number;
  }) {
    const args = yield* Schema.decodeUnknownEffect(
      CommerceDiscoveryArgumentsSchema,
      QUERY_PARSE_OPTIONS,
    )(step.arguments).pipe(Effect.mapError(planningSchemaFailure));
    const trusted = expected.arguments;
    if (
      empty ||
      expected.limit === 0 ||
      step.limit !== expected.limit ||
      args.kind !== trusted.kind ||
      args.query !== trusted.query ||
      args.languageTag !== trusted.languageTag ||
      args.cursor !== trusted.cursor ||
      args.facets !== trusted.facets
    ) {
      return yield* new SearchPlanningInvalid({ code: 'requirements-changed' });
    }
    return yield* Effect.void;
  });
};

/** A complete-set request has no candidate proposal and cannot enter the candidate runtime. */
export const proposeDiscoveryPlan = Effect.fn('CommerceSearch.proposeDiscoveryPlan')(function* propose({
  authority,
  context,
  defaultSort = relevance,
  intent,
  limits,
  mode: requestedMode,
  preferences = [],
  suggestionCaps,
}: CommercePlanInput) {
  if (intent.purpose === emptyQuery) {
    return { kind: emptyQuery } satisfies SkippedDiscoveryPlan;
  }
  const { ambiguities, predicates } = yield* deriveHardPredicates(intent, authority, context.scope.tenantId);
  const mode = requestedMode ?? (intent.purpose === 'browse' ? 'browse' : 'candidates');
  const sortKey =
    intent.kind === 'suggestions' ? relevance : ((intent.kind === 'listing' ? intent.sort : undefined) ?? defaultSort);
  const request: PlanningRequest = {
    ambiguities,
    context,
    limits: { ...limits, steps: 1, traversals: 0 },
    mode,
    predicates,
    preferences,
    requiredOperations: mode === completeMode ? [] : [commerceDiscoveryOperation],
    sort: { direction: ascending.has(sortKey) ? 'asc' : 'desc', key: sortKey },
  };
  if (mode === completeMode) {
    if (ambiguities.length > 0) {
      return yield* new SearchPlanningClarification({ questions: ambiguities });
    }
    return { intent, kind: completeMode, request } satisfies CompleteDiscoveryPlan;
  }
  const read = discoveryRead({ intent, suggestionCaps });
  if (read.limit === 0 || read.limit > limits.candidates) {
    if (ambiguities.length > 0) {
      return yield* new SearchPlanningClarification({ questions: ambiguities });
    }
    if (read.limit === 0) {
      return { kind: 'no_suggestions' } satisfies SkippedDiscoveryPlan;
    }
    return yield* new SearchPlanningBudgetExceeded({ code: 'reservation' });
  }
  const proposal = yield* Schema.decodeUnknownEffect(
    UntrustedSearchPlanSchema,
    QUERY_PARSE_OPTIONS,
  )({
    budget: request.limits,
    mode,
    predicates,
    preferences: request.preferences,
    sort: request.sort,
    steps: [
      {
        ...read,
        dependsOn: [],
        id: 'discovery',
        operation: commerceDiscoveryOperation,
      },
    ],
  }).pipe(Effect.mapError(planningSchemaFailure));
  return { kind: 'planned', proposal, request } satisfies CandidateDiscoveryPlan;
});
