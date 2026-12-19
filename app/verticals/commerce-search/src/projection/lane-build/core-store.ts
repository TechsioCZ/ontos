import { CoreSearchProjectionStore, makeCoreSearchProjectionStoreLive } from '@app/core-runtime';
import type { CoreSearchProjectionRegistration, CoreSearchProjectionStoreService } from '@app/core-runtime';
import type { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { CoreSearchStructuredStore } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredStoreService } from '@app/core-runtime/search/structured/contracts';
import { makeCoreSearchStructuredStoreLive } from '@app/core-runtime/search/structured/live';
import { Context, Effect, Layer } from 'effect';

type StoreLayer = ReturnType<typeof makeCoreSearchProjectionStoreLive>;
type StoreServices = Layer.Services<StoreLayer> | Layer.Success<typeof CzechMorphologyDictionaryLive>;

/**
 * The Core projection store of one claimed lane. Its registration binds exactly that lane's structured profile
 * and activation evidence, so a store never resolves another lane's descriptor; it shares the worker's Core
 * database and the installed morphology lexicons the host provides. A retired lane's reclamation also takes the
 * structured store of its registration, whose generation retirement deletes the rows of replaced generations.
 */
export class DiscoveryLaneStores extends Context.Service<
  DiscoveryLaneStores,
  {
    readonly forRegistration: (
      registration: CoreSearchProjectionRegistration,
    ) => Effect.Effect<CoreSearchProjectionStoreService>;
    readonly forRetirement: (registration: CoreSearchProjectionRegistration) => Effect.Effect<{
      readonly projection: CoreSearchProjectionStoreService;
      readonly structured: CoreSearchStructuredStoreService;
    }>;
  }
>()('@app/commerce-search/projection/lane-build/core-store/DiscoveryLaneStores') {}

export const DiscoveryLaneStoresLive = Layer.effect(
  DiscoveryLaneStores,
  Effect.gen(function* makeDiscoveryLaneStores() {
    const services = yield* Effect.context<StoreServices>();
    return {
      forRegistration: (registration) =>
        Effect.scoped(Layer.build(makeCoreSearchProjectionStoreLive([registration]))).pipe(
          Effect.map((built) => Context.get(built, CoreSearchProjectionStore)),
          Effect.provideContext(services),
        ),
      forRetirement: (registration) =>
        Effect.scoped(
          Layer.build(
            Layer.merge(
              makeCoreSearchProjectionStoreLive([registration]),
              makeCoreSearchStructuredStoreLive([registration]),
            ),
          ),
        ).pipe(
          Effect.map((built) => ({
            projection: Context.get(built, CoreSearchProjectionStore),
            structured: Context.get(built, CoreSearchStructuredStore),
          })),
          Effect.provideContext(services),
        ),
    };
  }),
);
