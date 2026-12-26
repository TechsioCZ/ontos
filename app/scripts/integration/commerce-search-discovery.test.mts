import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it } from 'effect-rstest';

import { verifyDiscoveryJourney } from './support/commerce-search-discovery-evidence.mts';
import { runDiscoveryHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { services } from './support/commerce-search-discovery-services.mts';

it.live(
  'H1–H6: Current Guest and Retail discovery, revocation, structured codes and governed recovery',
  () =>
    Effect.scoped(runDiscoveryHost).pipe(
      Effect.flatMap(verifyDiscoveryJourney),
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);
