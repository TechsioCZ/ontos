import { Effect } from 'effect';

import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { runB2bDiscovery } from './support/commerce-search-discovery-b2b.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

it.layer(discoveryServices, { excludeTestServices: true })((suite) => {
  suite.effect(
    'B1/B2/H2: business buyers search only their own company, through the real storefront, owners and indexes',
    () => Effect.scoped(runB2bDiscovery).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    600_000,
  );
});
