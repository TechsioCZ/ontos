import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { GuestDiscoveryRelease } from './support/commerce-search-discovery-host.spec.mts';
import { runLinksDiscovery } from './support/commerce-search-discovery-links.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';
import { runUnitsDiscovery } from './support/commerce-search-discovery-units.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

it.layer(GuestDiscoveryRelease.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'E1: a range in a converted Unit finds and counts Products in two Tenants with their own storefronts, Units and axes',
    () =>
      Effect.scoped(runUnitsDiscovery).pipe(
        Effect.provide(discoveryOwnerActionLayer),
        Effect.provide(services),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      ),
    600_000,
  );

  suite.effect(
    'F5: Search links are the Registry Current Product, Category, Content and exact Variant addresses across moves',
    () =>
      Effect.scoped(runLinksDiscovery).pipe(
        Effect.provide(discoveryOwnerActionLayer),
        Effect.provide(services),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      ),
    600_000,
  );
});
