import type { FullSearchIntent, SuggestionIntent } from './request.ts';
import type { StorefrontFullSearchRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { DateTime, Effect, Predicate } from 'effect';

import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import {
  copyConfiguration,
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
  withGroupReads,
} from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import { withStorefrontFastPath } from './fast-path.ts';
import { noteGuestRefusal } from './guest-timing.ts';
import type { DiscoveryQueryBinding } from './discovery-pipeline.ts';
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
import { refuseCoreQuery, unavailableCoreQuery } from './order.ts';
import { mapDiscoveryOutcome } from './outcome.ts';
import { decodeFullSearch } from './request.ts';

export const categories = 'categories';
export const content = 'content';
type Unavailable = ReturnType<typeof unavailableCoreQuery>;
interface DisabledGroup {
  readonly setting: 'TENANT' | 'STOREFRONT';
  readonly state: 'disabled';
}
interface ReadyGroup<Hit> {
  readonly hits: readonly Hit[];
  readonly state: 'ready';
}
type OptionalGroup = typeof categories | typeof content;
export interface OptionalHit {
  readonly categories: CommerceSearchCategoryHit;
  readonly content: CommerceSearchContentHit;
}

type GroupRead<Hit, E, R> = (
  intent: FullSearchIntent | SuggestionIntent,
  binding: DiscoveryQueryBinding,
  limit: number,
) => Effect.Effect<readonly Hit[], E, R>;

export type OptionalGroupReaders<E, R> = { readonly [Group in OptionalGroup]?: GroupRead<OptionalHit[Group], E, R> };

// Adapters receive values, not the operation's admission or another adapter's objects.
const copyAdapterValue = <A>(value: A): A => {
  if (DateTime.isDateTime(value) && DateTime.isUtc(value)) {
    const instant = value.pipe(DateTime.toEpochMillis, DateTime.makeUnsafe);
    return Object.assign(instant, value, { partsUtc: instant.partsUtc });
  }
  if (Array.isArray(value)) {
    return Object.assign([], value, value.map(copyAdapterValue));
  }
  return Predicate.isObject(value)
    ? { ...value, ...Object.fromEntries(Object.entries(value).map(([key, member]) => [key, copyAdapterValue(member)])) }
    : value;
};

/**
 * The binding one adapter receives: its own copy of the admitted lane and the question, so a mutating adapter cannot
 * reach another adapter's objects, and the operation's own configuration. A served binding's configuration is copied
 * once when it is bound (per request, or per lane on the fast path) and is read-only all the way down, its provenance
 * included (`copyConfiguration`), so it is handed out as it is: no adapter can change what another adapter or a later
 * request reads, and copying it again per adapter would repeat that work for a value that cannot differ.
 */
export const copyAdapterBinding = ({ configuration, ...binding }: DiscoveryQueryBinding): DiscoveryQueryBinding => ({
  ...copyAdapterValue(binding),
  configuration: copyConfiguration(configuration),
});

const capability = { categories: 'catalog.category-public', content: 'content.publication' } as const;

/**
 * One optional group in two steps: what is decided without its owner (a missing reader or capability refuses at
 * once), and the owner call with the check of its answer. The call runs only when the returned effect runs.
 */
export const prepareOptionalGroup = <Group extends OptionalGroup, E, R>(
  group: Group,
  intent: FullSearchIntent | SuggestionIntent,
  binding: DiscoveryQueryBinding,
  limit: number,
  states: CommerceSearchCapabilityStates,
  readers: OptionalGroupReaders<E, R>,
): Effect.Effect<Effect.Effect<readonly OptionalHit[Group][], Unavailable, R>, Unavailable> => {
  const { languageTag, tenantId } = binding.discovery.guest;
  const reader: GroupRead<OptionalHit[Group], E, R> | undefined = readers[group];
  return reader === undefined || states[capability[group]].kind !== 'installed'
    ? refuseCoreQuery('GroupReaderMissing')
    : Effect.succeed(
        Effect.suspend(() => reader(copyAdapterValue(intent), copyAdapterBinding(binding), limit)).pipe(
          Effect.tapError(() => noteGuestRefusal('GroupReadFailed')),
          Effect.mapError(unavailableCoreQuery),
          Effect.flatMap((returned) => {
            const hits = copyAdapterValue(returned);
            return hits.every(({ identity }) =>
              identity.kind === 'category'
                ? group === categories && identity.categoryRef.tenantId === tenantId
                : group === content && identity.contentRef.tenantId === tenantId && identity.language === languageTag,
            )
              ? Effect.succeed(hits)
              : refuseCoreQuery('GroupHitOutsideScope');
          }),
        ),
      );
};

export const explicitSetting = (binding: DiscoveryQueryBinding, path: string) => {
  const origin = binding.configuration.provenance.get(path)?.kind;
  return origin === 'TENANT' || origin === 'STOREFRONT' ? origin : undefined;
};

/** A Full Search group: disabled by an explicit setting, refused, or its owner read (see `prepareOptionalGroup`). */
const prepareFullGroup = <Group extends OptionalGroup, E, R>(
  group: Group,
  intent: FullSearchIntent,
  binding: DiscoveryQueryBinding,
  states: CommerceSearchCapabilityStates,
  readers: OptionalGroupReaders<E, R>,
): Effect.Effect<Effect.Effect<DisabledGroup | ReadyGroup<OptionalHit[Group]>, Unavailable, R>, Unavailable> => {
  if (!binding.configuration.options.fullSearch[group]) {
    const setting = explicitSetting(binding, `fullSearch.${group}`);
    return setting === undefined
      ? refuseCoreQuery('GroupDisabledImplicitly')
      : Effect.succeed(Effect.succeed({ setting, state: 'disabled' } as const));
  }
  return prepareOptionalGroup(group, intent, binding, intent.pageSize ?? 24, states, readers).pipe(
    Effect.map(Effect.map((hits) => ({ hits, state: 'ready' }) as const)),
  );
};

export const readOptionalGroups = Effect.fnUntraced(function* readOptionalGroups<A, B, E, R>(
  categoryRead: Effect.Effect<A, E, R>,
  contentRead: Effect.Effect<B, E, R>,
) {
  const [categoryResult, contentResult] = yield* Effect.all([Effect.result(categoryRead), Effect.result(contentRead)], {
    concurrency: 1,
  });
  return {
    categoryResult: yield* Effect.fromResult(categoryResult),
    contentResult: yield* Effect.fromResult(contentResult),
  };
});

export const runFullSearch: <E, R, GroupError = never, GroupEnv = never>(
  request: typeof StorefrontFullSearchRequestSchema.Encoded,
  options: PagedProductOptions<E, R>,
  context: GroupQueryContext,
  readers?: OptionalGroupReaders<GroupError, GroupEnv>,
) => Effect.Effect<GroupResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv | GroupEnv> =
  Effect.fnUntraced(function* execute<E, R, GroupError, GroupEnv>(
    request: typeof StorefrontFullSearchRequestSchema.Encoded,
    options: PagedProductOptions<E, R>,
    context: GroupQueryContext,
    readers: OptionalGroupReaders<GroupError, GroupEnv> = {},
  ): Effect.fn.Return<
    Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>,
    E | GroupReaderError | BindingError,
    R | GroupReaderEnv | GroupEnv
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
      const registry = yield* CommerceSearchCapabilities;
      const states = yield* registry.read;
      // A group refused without its owner answers before the Product query, Categories first. The owners' routine reads
      // run in the release's Search transaction: neither answer decides the other or the coverage. They are read once,
      // and a refusal of either still answers the request ahead of the Product query's own outcome, Categories first.
      const [categoryRead, contentRead] = yield* Effect.all(
        [
          prepareFullGroup(categories, intent, binding, states, readers),
          prepareFullGroup(content, intent, binding, states, readers),
        ],
        { concurrency: 1 },
      );
      const groups = readOptionalGroups(categoryRead, contentRead);
      const released = yield* withGroupReads(
        groups,
        (groupReads) => runBoundDiscoveryQuery({ ...input, groupReads }, binding, runContext),
        runContext,
      ).pipe(Effect.catchTag('RestartRequired', (error) => Effect.succeed(error)));
      if (!('result' in released)) {
        return yield* mapDiscoveryOutcome(intent, released);
      }
      const {
        result,
        value: { categoryResult, contentResult },
      } = released;
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      const hits = yield* assembleProducts(observation);
      const response = yield* mapDiscoveryOutcome(intent, {
        categories: categoryResult,
        content: contentResult,
        // The order of the configuration this answer was computed under, never of the groups' contents.
        groupOrder: binding.configuration.options.groupOrder,
        kind: intent.kind,
        products: publicProductPage(result.page, hits),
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
  });
