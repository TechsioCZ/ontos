import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it } from 'effect-rstest';

import { runLinksDiscovery } from './support/commerce-search-discovery-links.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { services } from './support/commerce-search-discovery-services.mts';
import { runUnitsDiscovery } from './support/commerce-search-discovery-units.mts';

it.live(
  'E1: a range in a converted Unit finds and counts Products in two Tenants with their own storefronts, Units and axes',
  () =>
    Effect.scoped(runUnitsDiscovery).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);

it.live(
  'F4/F5: scoped articles open only on their storefront and Search links are the Registry Current Product, Category, Content and exact Variant addresses across moves',
  () =>
    Effect.scoped(runLinksDiscovery).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);
