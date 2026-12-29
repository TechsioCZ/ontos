import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it } from 'effect-rstest';

import { GuestDiscoveryRelease, runDiscoveryLayeringHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { services } from './support/commerce-search-discovery-services.mts';

it.layer(GuestDiscoveryRelease.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'I1/I8, G5 and E3: two storefronts keep their own configuration, withdrawals and Category counts across rebuild and rollback',
    () =>
      Effect.scoped(runDiscoveryLayeringHost).pipe(
        Effect.provide(discoveryOwnerActionLayer),
        Effect.provide(services),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      ),
    600_000,
  );
});
