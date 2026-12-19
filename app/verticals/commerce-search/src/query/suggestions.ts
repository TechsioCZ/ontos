import { DateTime, Effect } from 'effect';

import { commerceSearchIdentityKey } from '@app/commerce-search-contracts/domain/discovery-result';
import type { CommerceSearchResultIdentity } from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import {
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
  withGroupReads,
  withBoundOptionalGroupRelease,
} from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import { withStorefrontFastPath } from './fast-path.ts';
import {
  categories,
  content,
  copyAdapterBinding,
  explicitSetting,
  prepareOptionalGroup,
  readOptionalGroups,
} from './full-search.ts';
import type { OptionalGroupReaders, OptionalHit } from './full-search.ts';
import { assembleProducts, ensureGroupRelease, productGroup, productQueryInput } from './listing.ts';
import type {
  BindingError,
  GroupQueryContext,
  GroupReaderEnv,
  GroupReaderError,
  GroupResponse,
  ProductQueryOptions,
} from './listing.ts';
import { unavailableCoreQuery } from './order.ts';
import { mapDiscoveryOutcome } from './outcome.ts';
import { SUGGESTION_LIMIT_MAXIMA } from '../configuration/policy/effective.ts';
import { decodeSuggestions } from './request.ts';
import type { StorefrontSuggestionsRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';

const categoryGroup = 'CATEGORIES';
const contentGroup = 'CONTENT';
const suppressed = { limit: 0, state: 'disabled' } as const;
const limitsWithinPlatformBounds = (limits: {
  readonly categories: number;
  readonly content: number;
  readonly products: number;
}) =>
  limits.products <= SUGGESTION_LIMIT_MAXIMA.products &&
  limits.categories <= SUGGESTION_LIMIT_MAXIMA.categories &&
  limits.content <= SUGGESTION_LIMIT_MAXIMA.content;
const ready = <Hit extends { readonly identity: CommerceSearchResultIdentity }>(
  hits: readonly Hit[],
  limit: number,
) => {
  const unique = new Map<string, Hit>();
  for (const hit of hits) {
    const key = commerceSearchIdentityKey(hit.identity);
    if (!unique.has(key)) {
      unique.set(key, hit);
    }
  }
  return { hits: [...unique.values()].slice(0, limit), state: 'ready' as const };
};

/**
 * One optional group of suggestions: suppressed at limit 0, refused without its owner, or its owner's hits up to the
 * limit, read when the returned effect runs.
 */
const prepareSuggestionGroup = <Group extends keyof OptionalHit, E, R>(
  group: Group,
  limit: number,
  {
    binding,
    intent,
    readers,
    states,
  }: {
    readonly binding: Parameters<typeof prepareOptionalGroup>[2];
    readonly intent: Parameters<typeof prepareOptionalGroup>[1];
    readonly readers: OptionalGroupReaders<E, R>;
    readonly states: Parameters<typeof prepareOptionalGroup>[4];
  },
): Effect.Effect<
  Effect.Effect<
    typeof suppressed | ReturnType<typeof ready<OptionalHit[Group]>>,
    ReturnType<typeof unavailableCoreQuery>,
    R
  >,
  ReturnType<typeof unavailableCoreQuery>
> =>
  limit === 0
    ? Effect.succeed(Effect.succeed(suppressed))
    : prepareOptionalGroup(group, intent, binding, limit, states, readers).pipe(
        Effect.map(Effect.map((hits) => ready(hits, limit))),
      );

export const runSuggestions: <E, R, GroupError = never, GroupEnv = never>(
  request: typeof StorefrontSuggestionsRequestSchema.Encoded,
  options: ProductQueryOptions<E, R>,
  context: GroupQueryContext,
  readers?: OptionalGroupReaders<GroupError, GroupEnv>,
) => Effect.Effect<GroupResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv | GroupEnv> =
  Effect.fnUntraced(function* execute<E, R, GroupError, GroupEnv>(
    request: typeof StorefrontSuggestionsRequestSchema.Encoded,
    options: ProductQueryOptions<E, R>,
    context: GroupQueryContext,
    readers: OptionalGroupReaders<GroupError, GroupEnv> = {},
  ): Effect.fn.Return<
    Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>,
    E | GroupReaderError | BindingError,
    R | GroupReaderEnv | GroupEnv
  > {
    const intent = yield* decodeSuggestions(request);
    const suggestions = Effect.fnUntraced(function* suggestions(runContext: typeof context) {
      const binding = yield* resolveServingDiscoveryBinding(productQueryInput(intent, options, 1, false), runContext);
      if ('kind' in binding) {
        return yield* mapDiscoveryOutcome(intent, binding);
      }
      const { autocompleteEnabled, autocompleteLimits, groupOrder } = binding.configuration.options;
      if (!autocompleteEnabled) {
        const setting = explicitSetting(binding, 'autocompleteEnabled');
        return setting === undefined
          ? yield* unavailableCoreQuery()
          : yield* mapDiscoveryOutcome(intent, { kind: 'disabled', setting });
      }
      const { categories: categoryLimit, content: contentLimit, products: productLimit } = autocompleteLimits;
      if (!limitsWithinPlatformBounds(autocompleteLimits)) {
        return yield* unavailableCoreQuery();
      }
      // A group refused without its owner answers before any owner read; the two owner reads are independent.
      const prepareGroups = Effect.fnUntraced(function* prepareGroups() {
        const registry = yield* CommerceSearchCapabilities;
        const states = yield* registry.read;
        const read = { binding, intent, readers, states };
        const [categoryRead, contentRead] = yield* Effect.all(
          [
            prepareSuggestionGroup(categories, categoryLimit, read),
            prepareSuggestionGroup(content, contentLimit, read),
          ],
          { concurrency: 1 },
        );
        // Two independent owner reads, one after the other in one Search transaction: neither answer decides whether
        // the other is asked.
        const groupsRead = readOptionalGroups(categoryRead, contentRead);
        return { groupsRead };
      });
      const readGroups = () => prepareGroups().pipe(Effect.flatMap(({ groupsRead }) => groupsRead));
      const resolveProfileMetrics = () => {
        const { configuration, discovery } = copyAdapterBinding(binding);
        return options.resolveTerms(discovery, configuration);
      };
      const optionalOnly =
        productLimit === 0 && (categoryLimit > 0 || contentLimit > 0)
          ? yield* resolveProfileMetrics().pipe(
              Effect.flatMap(({ metrics }) =>
                withBoundOptionalGroupRelease(
                  { ...binding, profileMetrics: Object.values(metrics) },
                  runContext,
                  readGroups,
                ),
              ),
            )
          : undefined;
      // With Products asked, the Category and Content owners' routines are read in the release's Search transaction
      // instead of before the Product query; their refusal still answers the request ahead of the Product query's own
      // outcome.
      const input = productQueryInput(intent, options, productLimit, false);
      const mixed =
        productLimit === 0
          ? undefined
          : yield* withGroupReads(
              (yield* prepareGroups()).groupsRead,
              (groupReads) => runBoundDiscoveryQuery({ ...input, groupReads }, binding, runContext),
              runContext,
            ).pipe(Effect.catchTag('RestartRequired', unavailableCoreQuery));
      const result = mixed?.result;
      const { categoryResult, contentResult } = optionalOnly?.value ??
        mixed?.value ?? { categoryResult: suppressed, contentResult: suppressed };
      const observation = result === undefined ? undefined : readVerifiedDiscoveryPage(result.verifiedPage);
      const productResult =
        observation === undefined ? suppressed : ready(yield* assembleProducts(observation), productLimit);
      const groups = {
        [categoryGroup]: { group: categoryGroup, result: categoryResult },
        [contentGroup]: { group: contentGroup, result: contentResult },
        [productGroup]: { group: productGroup, result: productResult },
      };
      const response = yield* mapDiscoveryOutcome(intent, {
        groups: groupOrder.map((group) => groups[group]),
        kind: intent.kind,
      });
      if (observation !== undefined) {
        yield* ensureGroupRelease(observation);
      } else if (optionalOnly !== undefined) {
        const at = yield* DateTime.now;
        if (!optionalOnly.proof.allowsReleaseAt(at)) {
          return yield* unavailableCoreQuery();
        }
      }
      return response;
    });
    if (context.retail !== undefined) {
      // Neither anonymous memoization nor speculative Guest admission may run for an identified question.
      return yield* suggestions(context);
    }
    return yield* withStorefrontFastPath(
      intent.languageTag,
      context,
      options.requestedMarketId,
      suggestions,
      withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, (runContext) =>
        withPublicationRestart(runContext, suggestions),
      ),
    );
  });
