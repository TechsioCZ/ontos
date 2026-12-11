import type { FullSearchIntent, SuggestionIntent } from './request.ts';
import type { StorefrontFullSearchRequestSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { DateTime, Effect, Predicate } from 'effect';

import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../capabilities/registry.ts';
import {
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
} from './discovery-pipeline.ts';
import { withDeferredAdmission } from './context.ts';
import type { DiscoveryQueryBinding } from './discovery-pipeline.ts';
import { assembleProducts, ensureGroupRelease, productQueryInput, publicProductPage } from './listing.ts';
import type {
  BindingError,
  GroupQueryContext,
  GroupReaderEnv,
  GroupReaderError,
  GroupResponse,
  PagedProductOptions,
} from './listing.ts';
import { unavailableCoreQuery } from './order.ts';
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
interface OptionalHit {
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
    const instant = DateTime.makeUnsafe(DateTime.toEpochMillis(value));
    return Object.assign(instant, value, { partsUtc: instant.partsUtc });
  }
  if (Array.isArray(value)) {
    return Object.assign([], value, value.map(copyAdapterValue));
  }
  return Predicate.isObject(value)
    ? { ...value, ...Object.fromEntries(Object.entries(value).map(([key, member]) => [key, copyAdapterValue(member)])) }
    : value;
};

export const copyAdapterBinding = ({
  configuration: { provenance, ...configuration },
  ...binding
}: DiscoveryQueryBinding): DiscoveryQueryBinding => ({
  ...copyAdapterValue(binding),
  configuration: { ...copyAdapterValue(configuration), provenance: new Map(copyAdapterValue([...provenance])) },
});

const capability = { categories: 'catalog.category-public', content: 'content.publication' } as const;
export const readOptionalGroup = <Group extends OptionalGroup, E, R>(
  group: Group,
  intent: FullSearchIntent | SuggestionIntent,
  binding: DiscoveryQueryBinding,
  limit: number,
  states: CommerceSearchCapabilityStates,
  readers: OptionalGroupReaders<E, R>,
): Effect.Effect<readonly OptionalHit[Group][], Unavailable, R> => {
  const { languageTag, tenantId } = binding.discovery.guest;
  const reader: GroupRead<OptionalHit[Group], E, R> | undefined = readers[group];
  return reader === undefined || states[capability[group]].kind !== 'installed'
    ? Effect.fail(unavailableCoreQuery())
    : Effect.suspend(() => reader(copyAdapterValue(intent), copyAdapterBinding(binding), limit)).pipe(
        Effect.mapError(unavailableCoreQuery),
        Effect.flatMap((returned) => {
          const hits = copyAdapterValue(returned);
          return hits.every(({ identity }) =>
            identity.kind === 'category'
              ? group === categories && identity.categoryRef.tenantId === tenantId
              : group === content && identity.contentRef.tenantId === tenantId && identity.language === languageTag,
          )
            ? Effect.succeed(hits)
            : Effect.fail(unavailableCoreQuery());
        }),
      );
};

export const explicitSetting = (binding: DiscoveryQueryBinding, path: string) => {
  const origin = binding.configuration.provenance.get(path)?.kind;
  return origin === 'TENANT' || origin === 'STOREFRONT' ? origin : undefined;
};

const readFullGroup = Effect.fnUntraced(function* readFullGroup<Group extends OptionalGroup, E, R>(
  group: Group,
  intent: FullSearchIntent,
  binding: DiscoveryQueryBinding,
  states: CommerceSearchCapabilityStates,
  readers: OptionalGroupReaders<E, R>,
): Effect.fn.Return<DisabledGroup | ReadyGroup<OptionalHit[Group]>, Unavailable, R> {
  if (!binding.configuration.options.fullSearch[group]) {
    const setting = explicitSetting(binding, `fullSearch.${group}`);
    return setting === undefined ? yield* unavailableCoreQuery() : ({ setting, state: 'disabled' } as const);
  }
  const hits = yield* readOptionalGroup(group, intent, binding, intent.pageSize ?? 24, states, readers);
  return { hits, state: 'ready' } as const;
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
        return yield* unavailableCoreQuery();
      }
      const registry = yield* CommerceSearchCapabilities;
      const states = yield* registry.read;
      const groups = yield* readFullGroup(categories, intent, binding, states, readers).pipe(
        Effect.flatMap((categoryResult) =>
          readFullGroup(content, intent, binding, states, readers).pipe(
            Effect.map((contentResult) => ({ categoryResult, contentResult })),
          ),
        ),
      );
      const { categoryResult, contentResult, result } = yield* runBoundDiscoveryQuery(input, binding, runContext).pipe(
        Effect.catchTag('RestartRequired', (error) => Effect.succeed(error)),
        Effect.map((pageResult) => ({ ...groups, result: pageResult })),
      );
      if (!('kind' in result)) {
        return yield* mapDiscoveryOutcome(intent, result);
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      const hits = yield* assembleProducts(observation);
      const response = yield* mapDiscoveryOutcome(intent, {
        categories: categoryResult,
        content: contentResult,
        kind: intent.kind,
        products: publicProductPage(result.page, hits),
      });
      yield* ensureGroupRelease(observation);
      return response;
    });
    return yield* withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, (runContext) =>
      withPublicationRestart(runContext, search),
    );
  });
