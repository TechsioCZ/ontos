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
 * The Core structured store a storefront read pages one lane with. Its registration binds exactly the lane the read
 * validated (the profile the worker indexed it under), over the host's Core database and installed morphology lexicons.
 */
export class DiscoveryReadStores extends Context.Service<
  DiscoveryReadStores,
  { readonly forLane: (structured: Structured) => Effect.Effect<CoreSearchStructuredStoreService> }
>()('@app/commerce-search/query/lane-store/DiscoveryReadStores') {}

/*
 * A storefront read calls Core's search stores from inside its Search read transaction, so each lane page and
 * generation read leaves that transaction (Core's stores own their transactions); the pipeline then checks the
 * page's basis against the lane it bound.
 */
export const DiscoveryReadStoresLive = Layer.effect(
  DiscoveryReadStores,
  Effect.gen(function* makeDiscoveryReadStores() {
    const services = yield* Effect.context<StoreServices>();
    const outside = yield* coreSearchReadOutsideTransaction;
    return {
      forLane: (structured) =>
        Effect.scoped(Layer.build(makeCoreSearchStructuredStoreLive([discoveryReadRegistration(structured)]))).pipe(
          Effect.map((built) => {
            const store = Context.get(built, CoreSearchStructuredStore);
            const leaving: CoreSearchStructuredStoreService = {
              ...store,
              queryPage: (input, scope) => outside(store.queryPage(input, scope)),
              readFacetDictionary: (input, scope) => outside(store.readFacetDictionary(input, scope)),
            };
            return leaving;
          }),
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
