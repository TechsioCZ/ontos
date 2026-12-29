import { Reactivity } from 'effect/reactivity';
import { Layer, Effect } from 'effect';

import { it } from 'effect-rstest';

import { GuestDiscoveryRelease, runDiscoveryNoticeHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

it.layer(Layer.merge(GuestDiscoveryRelease.layer, discoveryServices), { excludeTestServices: true })((suite) => {
  suite.effect(
    'E2/G2–G4: Product and Category notices update Guest results once, and scheduled withdrawal needs no rebuild',
    () =>
      Effect.scoped(runDiscoveryNoticeHost).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    600_000,
  );
});
