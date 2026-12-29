import { Reactivity } from 'effect/reactivity';
import { Layer, Effect } from 'effect';

import { it } from 'effect-rstest';

import { GuestDiscoveryRelease } from './support/commerce-search-discovery-host.spec.mts';
import { runLinksDiscovery } from './support/commerce-search-discovery-links.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

import { runUnitsDiscovery } from './support/commerce-search-discovery-units.mts';

it.layer(Layer.merge(GuestDiscoveryRelease.layer, discoveryServices), { excludeTestServices: true })((suite) => {
  suite.effect(
    'E1: a range in a converted Unit finds and counts Products in two Tenants with their own storefronts, Units and axes',
    () => Effect.scoped(runUnitsDiscovery).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    600_000,
  );

  suite.effect(
    'F4/F5: scoped articles open only on their storefront and Search links are the Registry Current Product, Category, Content and exact Variant addresses across moves',
    () => Effect.scoped(runLinksDiscovery).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    600_000,
  );
});
