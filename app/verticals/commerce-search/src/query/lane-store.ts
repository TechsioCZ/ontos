import { CoreSearchProjectionStore, makeCoreSearchProjectionStoreLive } from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import type { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { CoreSearchStructuredStore } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredStoreService } from '@app/core-runtime/search/structured/contracts';
import {
  coreSearchReadOutsideTransaction,
  makeCoreSearchStructuredStoreLive,
} from '@app/core-runtime/search/structured/live';
import { Context, Effect, Layer } from 'effect';

import { discoveryGenerationReadRegistration, discoveryReadRegistration } from '../projection/run/registration.ts';

type Structured = NonNullable<CoreSearchProjectionRegistration['structured']>;
type StoreServices =
  | Layer.Services<ReturnType<typeof makeCoreSearchStructuredStoreLive>>
  | Layer.Success<typeof CzechMorphologyDictionaryLive>;

/**
 * The Core structured store a storefront read pages one Product lane and its Category and Content group pages with.
 * Its registrations bind exactly the units the read validated (the profile each worker indexed them under), over the
 * host's Core database and installed morphology lexicons.
 */
export class DiscoveryReadStores extends Context.Service<
  DiscoveryReadStores,
  {
    readonly forLane: (
      structured: Structured,
      groups: readonly CoreSearchProjectionRegistration[],
    ) => Effect.Effect<CoreSearchStructuredStoreService>;
  }
>()('@app/commerce-search/query/lane-store/DiscoveryReadStores') {}

/*
 * Core owns its read transactions. Carry all arguments, including any population constraint, out of Search's
 * transaction for both the facet vocabulary and the matching page.
 */
export const laneReadsOutsideTransaction = (
  built: Context.Context<CoreSearchStructuredStore>,
  outside: Effect.Success<typeof coreSearchReadOutsideTransaction>,
): CoreSearchStructuredStoreService => {
  const store = Context.get(built, CoreSearchStructuredStore);
  return {
    ...store,
    queryPage: (...args) => outside(store.queryPage(...args)),
    readFacetDictionary: (...args) => outside(store.readFacetDictionary(...args)),
  };
};

export const DiscoveryReadStoresLive = Layer.effect(
  DiscoveryReadStores,
  Effect.gen(function* makeDiscoveryReadStores() {
    const services = yield* Effect.context<StoreServices>();
    const outside = yield* coreSearchReadOutsideTransaction;
    return {
      forLane: (structured, groups) =>
        Effect.scoped(
          Layer.build(makeCoreSearchStructuredStoreLive([discoveryReadRegistration(structured), ...groups])),
        ).pipe(
          Effect.map((built) => laneReadsOutsideTransaction(built, outside)),
          Effect.provideContext(services),
        ),
    };
  }),
);

/**
 * The Core projection store a storefront read checks each lane's published generation with: the store of
 * `DiscoveryGenerationRegistrationsLive`, its generation read taken outside the read transaction.
 */
export const DiscoveryGenerationStoreLive = Layer.effect(
  CoreSearchProjectionStore,
  Effect.gen(function* makeDiscoveryGenerationStore() {
    const store = yield* CoreSearchProjectionStore;
    const outside = yield* coreSearchReadOutsideTransaction;
    const leaving: (typeof CoreSearchProjectionStore)['Service'] = {
      ...store,
      readGeneration: (input, scope) => outside(store.readGeneration(input, scope)),
    };
    return leaving;
  }),
);

/** The Core projection store bound to the lane generation registration. */
export const DiscoveryGenerationRegistrationsLive = makeCoreSearchProjectionStoreLive([
  discoveryGenerationReadRegistration,
]);
