import { DateTime, Effect } from 'effect';

import { commerceSearchIdentityKey } from '@app/commerce-search-contracts/domain/discovery-result';
import type { CommerceSearchResultIdentity } from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import {
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withBoundOptionalGroupRelease,
} from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import { categories, content, copyAdapterBinding, explicitSetting, readOptionalGroup } from './full-search.ts';
import type { OptionalGroupReaders } from './full-search.ts';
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
import { decodeSuggestions } from './request.ts';
import type { StorefrontSuggestionsRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';

const categoryGroup = 'CATEGORIES';
const contentGroup = 'CONTENT';
const suppressed = { limit: 0, state: 'disabled' } as const;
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
      if (productLimit > 24) {
        return yield* unavailableCoreQuery();
      }
      const readGroups = Effect.fnUntraced(function* readGroups() {
        const registry = yield* CommerceSearchCapabilities;
        const states = yield* registry.read;
        const categoryResult =
          categoryLimit === 0
            ? suppressed
            : ready(
                yield* readOptionalGroup(categories, intent, binding, categoryLimit, states, readers),
                categoryLimit,
              );
        const contentResult =
          contentLimit === 0
            ? suppressed
            : ready(yield* readOptionalGroup(content, intent, binding, contentLimit, states, readers), contentLimit);
        return { categoryResult, contentResult };
      });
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
      const { categoryResult, contentResult } =
        optionalOnly?.value ??
        (productLimit === 0 ? { categoryResult: suppressed, contentResult: suppressed } : yield* readGroups());
      const input = productQueryInput(intent, options, productLimit, false);
      const result =
        productLimit === 0
          ? undefined
          : yield* runBoundDiscoveryQuery(input, binding, runContext).pipe(
              Effect.catchTag('RestartRequired', unavailableCoreQuery),
            );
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
    return yield* withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, suggestions);
  });
