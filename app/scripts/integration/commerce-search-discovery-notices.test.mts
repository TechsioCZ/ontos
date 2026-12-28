import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it } from 'effect-rstest';

import { GuestDiscoveryRelease, runDiscoveryNoticeHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { services } from './support/commerce-search-discovery-services.mts';

it.layer(GuestDiscoveryRelease.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'E2/G2–G4: Product and Category notices update Guest results once, and scheduled withdrawal needs no rebuild',
    () =>
      Effect.scoped(runDiscoveryNoticeHost).pipe(
        Effect.provide(discoveryOwnerActionLayer),
        Effect.provide(services),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      ),
    600_000,
  );
});
