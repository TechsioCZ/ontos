import { Effect } from 'effect';

import { commerceSearchIdentityKey } from '@app/commerce-search-contracts/domain/discovery-result';
import type { CommerceSearchResultIdentity } from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import type { DiscoveryGroupKind } from '../projection/groups/units.ts';
import {
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
} from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import { withStorefrontFastPath } from './fast-path.ts';
import { explicitSetting, groupOwnerInstalled } from './full-search.ts';
import { assembleProducts, ensureGroupRelease, productGroup, productQueryInput } from './listing.ts';
import type {
  BindingError,
  GroupQueryContext,
  GroupReaderEnv,
  GroupReaderError,
  GroupResponse,
  ProductQueryOptions,
} from './listing.ts';
import { refuseCoreQuery, unavailableCoreQuery } from './order.ts';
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

const groupOwnersInstalled = (states: CommerceSearchCapabilityStates, categoryLimit: number, contentLimit: number) =>
  (categoryLimit <= 0 || groupOwnerInstalled(states, categoryGroup)) &&
  (contentLimit <= 0 || groupOwnerInstalled(states, contentGroup));

export const runSuggestions: <E, R>(
  request: typeof StorefrontSuggestionsRequestSchema.Encoded,
  options: ProductQueryOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<GroupResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv> = Effect.fnUntraced(
  function* execute<E, R>(
    request: typeof StorefrontSuggestionsRequestSchema.Encoded,
    options: ProductQueryOptions<E, R>,
    context: GroupQueryContext,
  ): Effect.fn.Return<
    Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>,
    E | GroupReaderError | BindingError,
    R | GroupReaderEnv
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
      const registry = yield* CommerceSearchCapabilities;
      const states = yield* registry.read;
      if (!groupOwnersInstalled(states, categoryLimit, contentLimit)) {
        return yield* refuseCoreQuery('GroupReaderMissing');
      }
      const ask: Partial<Record<DiscoveryGroupKind, number>> = {};
      if (categoryLimit > 0) {
        ask.CATEGORIES = categoryLimit;
      }
      if (contentLimit > 0) {
        ask.CONTENT = contentLimit;
      }
      const askEmpty = ask.CATEGORIES === undefined && ask.CONTENT === undefined;
      if (productLimit === 0 && askEmpty) {
        const groups = {
          [categoryGroup]: { group: categoryGroup, result: suppressed },
          [contentGroup]: { group: contentGroup, result: suppressed },
          [productGroup]: { group: productGroup, result: suppressed },
        };
        return yield* mapDiscoveryOutcome(intent, {
          groups: groupOrder.map((group) => groups[group]),
          kind: intent.kind,
        });
      }
      const productInput = productQueryInput(intent, options, Math.max(productLimit, 1), false);
      const released = yield* runBoundDiscoveryQuery(
        askEmpty ? productInput : { ...productInput, groups: ask },
        binding,
        runContext,
      ).pipe(Effect.catchTag('RestartRequired', unavailableCoreQuery));
      const observation = readVerifiedDiscoveryPage(released.verifiedPage);
      const productResult = productLimit === 0 ? suppressed : ready(yield* assembleProducts(observation), productLimit);
      const categoryResult = categoryLimit === 0 ? suppressed : ready(released.groups?.categories ?? [], categoryLimit);
      const contentResult = contentLimit === 0 ? suppressed : ready(released.groups?.content ?? [], contentLimit);
      const groups = {
        [categoryGroup]: { group: categoryGroup, result: categoryResult },
        [contentGroup]: { group: contentGroup, result: contentResult },
        [productGroup]: { group: productGroup, result: productResult },
      };
      const response = yield* mapDiscoveryOutcome(intent, {
        groups: groupOrder.map((group) => groups[group]),
        kind: intent.kind,
      });
      yield* ensureGroupRelease(observation);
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
  },
);
