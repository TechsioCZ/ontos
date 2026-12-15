import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import { verifyDiscoveryJourney } from './support/commerce-search-discovery-evidence.mts';
import { runDiscoveryHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

it.live(
  'H1: Guest and Retail discovery, exact SKU, GTIN packaging, Category and Content groups, revoked Product detail',
  () =>
    Effect.scoped(runDiscoveryHost).pipe(
      Effect.flatMap(verifyDiscoveryJourney),
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provide(services),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  480_000,
);
