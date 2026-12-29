import { Reactivity } from 'effect/reactivity';
import { Effect } from 'effect';

import { it } from 'effect-rstest';

import { verifyDiscoveryJourney } from './support/commerce-search-discovery-evidence.mts';
import { runDiscoveryHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

it.layer(discoveryServices, { excludeTestServices: true })((suite) => {
  suite.effect(
    'H1–H6: Current Guest and Retail discovery, revocation, structured codes and governed recovery',
    () =>
      Effect.scoped(runDiscoveryHost).pipe(
        Effect.flatMap(verifyDiscoveryJourney),
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      ),
    600_000,
  );
});
