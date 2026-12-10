import { makeCoreSearchProjectionStoreLive } from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import type { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { CoreSearchStructuredStore } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredStoreService } from '@app/core-runtime/search/structured/contracts';
import { makeCoreSearchStructuredStoreLive } from '@app/core-runtime/search/structured/live';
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

export const DiscoveryReadStoresLive = Layer.effect(
  DiscoveryReadStores,
  Effect.gen(function* makeDiscoveryReadStores() {
    const services = yield* Effect.context<StoreServices>();
    return {
      forLane: (structured) =>
        Effect.scoped(Layer.build(makeCoreSearchStructuredStoreLive([discoveryReadRegistration(structured)]))).pipe(
          Effect.map((built) => Context.get(built, CoreSearchStructuredStore)),
          Effect.provideContext(services),
        ),
    };
  }),
);

/** The Core projection store a storefront read checks each lane's published generation with. */
export const DiscoveryGenerationStoreLive = makeCoreSearchProjectionStoreLive([discoveryGenerationReadRegistration]);
