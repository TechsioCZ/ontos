import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { runDiscoveryMetricHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

it.live(
  'E5/I4: signed Retail price and stock, private prices and owner outages under both selection policies',
  () =>
    Effect.scoped(runDiscoveryMetricHost).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  600_000,
);
