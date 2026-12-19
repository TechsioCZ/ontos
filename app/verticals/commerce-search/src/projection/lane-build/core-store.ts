import { CoreSearchProjectionStore, makeCoreSearchProjectionStoreLive } from '@app/core-runtime';
import type { CoreSearchProjectionRegistration, CoreSearchProjectionStoreService } from '@app/core-runtime';
import type { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { Context, Effect, Layer } from 'effect';

type StoreLayer = ReturnType<typeof makeCoreSearchProjectionStoreLive>;
type StoreServices = Layer.Services<StoreLayer> | Layer.Success<typeof CzechMorphologyDictionaryLive>;

/**
 * The Core projection store of one claimed lane. Its registration binds exactly that lane's structured profile
 * and activation evidence, so a store never resolves another lane's descriptor; it shares the worker's Core
 * database and the installed morphology lexicons the host provides.
 */
export class DiscoveryLaneStores extends Context.Service<
  DiscoveryLaneStores,
  {
    readonly forRegistration: (
      registration: CoreSearchProjectionRegistration,
    ) => Effect.Effect<CoreSearchProjectionStoreService>;
  }
>()('@app/commerce-search/projection/lane-build/core-store/DiscoveryLaneStores') {}

export const DiscoveryLaneStoresLive = Layer.effect(
  DiscoveryLaneStores,
  Effect.gen(function* makeDiscoveryLaneStores() {
    const services = yield* Effect.context<StoreServices>();
    return {
      forRegistration: (registration) =>
        makeCoreSearchProjectionStoreLive([registration]).pipe(
          Layer.build,
          Effect.scoped,
          Effect.map((built) => Context.get(built, CoreSearchProjectionStore)),
          Effect.provideContext(services),
        ),
    };
  }),
);
