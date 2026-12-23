import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { verifyDiscoveryJourney } from './support/commerce-search-discovery-evidence.mts';
import {
  runDiscoveryHost,
  runDiscoveryLayeringHost,
  runDiscoveryNoticeHost,
} from './support/commerce-search-discovery-host.spec.mts';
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
  'F4/F5: scoped articles open only on their storefront and Search links are the Registry Current Product, Category, Content and exact Variant addresses across moves',
  () =>
    Effect.scoped(runLinksDiscovery).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);

it.live(
  'E2/G2–G4: Product and Category notices update Guest results once, and scheduled withdrawal needs no rebuild',
  () =>
    Effect.scoped(runDiscoveryNoticeHost).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);

it.live(
  'I1/I8, G5 and E3: two storefronts keep their own configuration, withdrawals and Category counts across rebuild and rollback',
  () =>
    Effect.scoped(runDiscoveryLayeringHost).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);
