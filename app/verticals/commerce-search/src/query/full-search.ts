import type { StorefrontFullSearchRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { Effect } from 'effect';

import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import type { DiscoveryGroupKind } from '../projection/groups/units.ts';
import {
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
} from './discovery-pipeline.ts';
import type { DiscoveryQueryBinding } from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import { withStorefrontFastPath } from './fast-path.ts';
import {
  assembleProducts,
  ensureGroupRelease,
  pageStockRoster,
  productQueryInput,
  publicProductPage,
} from './listing.ts';
import type {
  BindingError,
  GroupQueryContext,
  GroupReaderEnv,
  GroupReaderError,
  GroupResponse,
  PagedProductOptions,
} from './listing.ts';
import { refuseCoreQuery } from './order.ts';
import type { unavailableCoreQuery } from './order.ts';
import { mapDiscoveryOutcome } from './outcome.ts';
import { decodeFullSearch } from './request.ts';

type Unavailable = ReturnType<typeof unavailableCoreQuery>;
interface DisabledGroup {
  readonly setting: 'TENANT' | 'STOREFRONT';
  readonly state: 'disabled';
}
type FullGroupState = 'read' | DisabledGroup;

const groupOption = { CATEGORIES: 'categories', CONTENT: 'content' } as const;
const ownerCapability = { CATEGORIES: 'catalog.category-public', CONTENT: 'content.publication' } as const;

export const explicitSetting = (binding: DiscoveryQueryBinding, path: string) => {
  const origin = binding.configuration.provenance.get(path)?.kind;
  return origin === 'TENANT' || origin === 'STOREFRONT' ? origin : undefined;
};

/** Whether the host installs the owner a group is checked with; an asked group without it is unavailable. */
export const groupOwnerInstalled = (states: CommerceSearchCapabilityStates, group: DiscoveryGroupKind) =>
  states[ownerCapability[group]].kind === 'installed';

/** A Full Search group: read from its pointed unit, disabled by an explicit setting, or refused. */
const fullGroup = Effect.fnUntraced(function* fullGroup(
  group: DiscoveryGroupKind,
  binding: DiscoveryQueryBinding,
): Effect.fn.Return<FullGroupState, Unavailable> {
  if (binding.configuration.options.fullSearch[groupOption[group]]) {
    return 'read';
  }
  const setting = explicitSetting(binding, `fullSearch.${groupOption[group]}`);
  return setting === undefined ? yield* refuseCoreQuery('GroupDisabledImplicitly') : { setting, state: 'disabled' };
});

const fullSearchGroups = Effect.fnUntraced(function* fullSearchGroups(
  binding: DiscoveryQueryBinding,
  pageSize: number,
) {
  // A group refused without its owner answers before the Product query, Categories first.
  const [categoryState, contentState] = yield* Effect.all(
    [fullGroup('CATEGORIES', binding), fullGroup('CONTENT', binding)],
    { concurrency: 1 },
  );
  const registry = yield* CommerceSearchCapabilities;
  const states = yield* registry.read;
  if (categoryState === 'read' && !groupOwnerInstalled(states, 'CATEGORIES')) {
    return yield* refuseCoreQuery('GroupReaderMissing');
  }
  if (contentState === 'read' && !groupOwnerInstalled(states, 'CONTENT')) {
    return yield* refuseCoreQuery('GroupReaderMissing');
  }
  const ask: Partial<Record<DiscoveryGroupKind, number>> = {};
  if (categoryState === 'read') {
    ask.CATEGORIES = pageSize;
  }
  if (contentState === 'read') {
    ask.CONTENT = pageSize;
  }
  return { ask, categoryState, contentState };
});

export const runFullSearch: <E, R>(
  request: typeof StorefrontFullSearchRequestSchema.Encoded,
  options: PagedProductOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<GroupResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv> = Effect.fnUntraced(
  function* execute<E, R>(
    request: typeof StorefrontFullSearchRequestSchema.Encoded,
    options: PagedProductOptions<E, R>,
    context: GroupQueryContext,
  ): Effect.fn.Return<
    Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>,
    E | GroupReaderError | BindingError,
    R | GroupReaderEnv
  > {
    const intent = yield* decodeFullSearch(request);
    const input = productQueryInput(intent, options, 24, options.total === true);
    const search = Effect.fnUntraced(function* fullSearch(runContext: typeof context) {
      const binding = yield* resolveServingDiscoveryBinding(input, runContext);
      if ('kind' in binding) {
        return yield* mapDiscoveryOutcome(intent, binding);
      }
      if (!binding.configuration.options.fullSearch.products) {
        return yield* refuseCoreQuery('ProductsDisabled');
      }
      const { ask, categoryState, contentState } = yield* fullSearchGroups(binding, intent.pageSize ?? 24);
      const released = yield* runBoundDiscoveryQuery(
        ask.CATEGORIES === undefined && ask.CONTENT === undefined ? input : { ...input, groups: ask },
        binding,
        runContext,
      ).pipe(Effect.catchTag('RestartRequired', (error) => Effect.succeed(error)));
      if (!('verifiedPage' in released)) {
        return yield* mapDiscoveryOutcome(intent, released);
      }
      const observation = readVerifiedDiscoveryPage(released.verifiedPage);
      const hits = yield* assembleProducts(observation);
      const response = yield* mapDiscoveryOutcome(intent, {
        categories:
          categoryState === 'read' ? { hits: released.groups?.categories ?? [], state: 'ready' } : categoryState,
        content: contentState === 'read' ? { hits: released.groups?.content ?? [], state: 'ready' } : contentState,
        // The order of the configuration this answer was computed under, never of the groups' contents.
        groupOrder: binding.configuration.options.groupOrder,
        kind: intent.kind,
        products: publicProductPage(released.page, hits),
      });
      yield* ensureGroupRelease(observation);
      if (intent.stock === 'current' && response.state === 'results' && 'categories' in response) {
        const stock = yield* pageStockRoster(
          options.stockRoster,
          binding.configuration.options,
          observation.page.hits,
          hits,
          observation.identity.catalogBasis,
        );
        return { ...response, products: { ...response.products, stock } };
      }
      return response;
    });
    if (context.retail !== undefined) {
      // Neither anonymous memoization nor speculative Guest admission may run for an identified question.
      return yield* search(context);
    }
    return yield* withStorefrontFastPath(
      intent.languageTag,
      context,
      options.requestedMarketId,
      search,
      withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, (runContext) =>
        withPublicationRestart(runContext, search),
      ),
    );
  },
);
