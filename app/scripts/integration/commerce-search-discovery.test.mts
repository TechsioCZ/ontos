import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { verifyDiscoveryJourney } from './support/commerce-search-discovery-evidence.mts';
import { runDiscoveryHost } from './support/commerce-search-discovery-host.spec.mts';
import { runLinksDiscovery } from './support/commerce-search-discovery-links.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { runUnitsDiscovery } from './support/commerce-search-discovery-units.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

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
  'F5: Search links are the Registry Current Product, Category, Content and exact Variant addresses across moves',
  () =>
    Effect.scoped(runLinksDiscovery).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);
