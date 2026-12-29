import { Reactivity } from 'effect/reactivity';
import { Layer, Effect } from 'effect';

import { it } from 'effect-rstest';

import { GuestDiscoveryRelease, runDiscoveryLayeringHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

it.layer(Layer.merge(GuestDiscoveryRelease.layer, discoveryServices), { excludeTestServices: true })((suite) => {
  suite.effect(
    'I1/I8, G5 and E3: two storefronts keep their own configuration, withdrawals and Category counts across rebuild and rollback',
    () =>
      Effect.scoped(runDiscoveryLayeringHost).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    600_000,
  );
});
